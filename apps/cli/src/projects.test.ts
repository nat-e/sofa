import {once} from 'node:events';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import type {Project, ProjectSummary} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {projectConfig, RESOURCES} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';
import type {Terminal} from './terminal.ts';

const DATES = {
  preparedAt: null,
  prepareError: null,
  prepareState: 'idle',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
} as const;
const LIFE_YAML = `name: life
resources:
  requests:
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi
  storage: 25Gi
instructions: |
  Be brief.
`;
const LIFE: Project = {
  ...projectConfig({name: 'life', instructions: 'Be brief.\n'}),
  id: '0197f3a0-0000-7000-8000-000000000000',
  ...DATES,
};

/** The change the editor makes when it opens a file. */
interface Edit {
  /** The file's new content. */
  write?: string;
  /** The text to replace, and its replacement. */
  replace?: [string, string];
  exitCode?: number;
}

interface Answer {
  status: number;
  /** The JSON to send. When missing, the connection is closed instead, except for 204. */
  body?: unknown;
}

interface RecordedRequest {
  method?: string;
  url?: string;
  body?: unknown;
}

/** A line of the editor's log: the file as it opened it. */
const OpenedFileSchema = z.object({content: z.string(), mode: z.literal(0o600)});

let directory: string;
let server: Server;
let apiUrl: string;
let requests: RecordedRequest[];
/** The answers to the next requests. */
let answers: Answer[];
let questions: string[];
let terminal: Terminal;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
  // The CLI writes its temporary files there
  await mkdir(join(directory, 'tmp'));
  vi.stubEnv('TMPDIR', join(directory, 'tmp'));

  requests = [];
  answers = [];
  server = createServer(async (request, response) => {
    const hasBody = request.method === 'POST' || request.method === 'PUT';
    const body = hasBody ? await json(request) : undefined;
    requests.push({method: request.method, url: request.url, body});
    const answer = answers.shift();
    if (answer?.status === 204) {
      response.writeHead(204).end();
      return;
    }
    if (answer?.body === undefined) {
      request.socket.destroy();
      return;
    }
    response.writeHead(answer.status).end(JSON.stringify(answer.body));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  apiUrl = `http://localhost:${port}`;
  vi.stubEnv('SOFA_API_URL', apiUrl);

  questions = [];
  terminal = {
    isInteractive: true,
    canPrompt: true,
    readInput: () => Promise.reject(new Error('Nothing to read')),
    readSecret: () => Promise.reject(new Error('No secret to type')),
    promptLine: () => Promise.reject(new Error('Nothing to type')),
    confirm(question) {
      questions.push(question);
      return Promise.resolve(true);
    },
    notify: () => undefined,
    promptContinue: () => Promise.reject(new Error('Nothing to wait for')),
  };
});

afterEach(async () => {
  expect(await readdir(join(directory, 'tmp'))).toEqual([]);
  vi.unstubAllEnvs();
  server.close();
  await rm(directory, {recursive: true});
});

/** Sets $VISUAL to an editor that does one edit each time it opens, and keeps what it opened. */
async function useEditor(...edits: Edit[]): Promise<void> {
  const script = join(directory, 'my editor.mjs');
  await writeFile(
    script,
    `import {appendFileSync, readFileSync, statSync, writeFileSync} from 'node:fs';
    const [, , log, path] = process.argv;
    const content = readFileSync(path, 'utf8');
    appendFileSync(log, JSON.stringify({content, mode: statSync(path).mode & 0o777}) + '\\n');
    const count = readFileSync(log, 'utf8').trimEnd().split('\\n').length;
    const {write, replace, exitCode = 0} = ${JSON.stringify(edits)}[count - 1];
    writeFileSync(path, replace ? content.replace(...replace) : (write ?? content));
    process.exit(exitCode);`,
  );
  vi.stubEnv('VISUAL', `"${process.execPath}" "${script}" '${join(directory, 'log')}'`);
}

/** Returns what the editor opened, each time. */
async function opened(): Promise<string[]> {
  const log = await readFile(join(directory, 'log'), 'utf8');
  return log
    .trimEnd()
    .split('\n')
    .map(line => OpenedFileSchema.parse(JSON.parse(line)).content);
}

async function writeYaml(yaml: string): Promise<string> {
  const path = join(directory, 'project.yaml');
  await writeFile(path, yaml);
  return path;
}

const VALIDATION_ERROR = {
  error: {
    code: 'VALIDATION_ERROR',
    message: 'Invalid project',
    details: [{path: 'repos.0.name', message: 'Too rude'}],
  },
};
const CONFLICT = {error: {code: 'PROJECT_ALREADY_EXISTS', message: 'Project life already exists'}};
const UNAVAILABLE = {error: {code: 'DATABASE_UNAVAILABLE', message: 'The database is unavailable'}};

describe('sofa projects', () => {
  const summary: ProjectSummary = {
    id: LIFE.id,
    name: 'life',
    resources: RESOURCES,
    paused: false,
    repoCount: 0,
    serviceCount: 0,
    previewCount: 0,
    ...DATES,
  };
  const projects = [
    summary,
    {
      ...summary,
      name: 'watch_club',
      resources: {...RESOURCES, limits: {cpu: '4', memory: '16Gi'}},
      paused: true,
      repoCount: 1,
      serviceCount: 12,
    },
  ];

  it('prints a table', async () => {
    answers = [{status: 200, body: {projects}}];

    expect(await runCli(['projects'])).toMatchInlineSnapshot(`
      "NAME        CPU     MEMORY    DISK  REPOS  SERVICES  PREVIEWS  PAUSED  PREPARED
      life        250m/-  3Gi/8Gi   25Gi  0      0         0         no      -
      watch_club  250m/4  3Gi/16Gi  25Gi  1      12        0         yes     -"
    `);
    expect(requests).toEqual([{method: 'GET', url: '/v1/projects'}]);
  });

  it('shows the most important state of each copy', async () => {
    const prepared = {preparedAt: '2026-12-25T03:09:59.000Z'};
    const failed = {...prepared, prepareError: 'Exit code 1'};
    const states: Array<[Partial<ProjectSummary>, string]> = [
      [{...failed, prepareState: 'running'}, 'running'],
      [{...failed, prepareState: 'queued'}, 'queued'],
      [failed, 'failed'],
      [prepared, '2026-12-25 03:09'],
      [{}, '-'],
    ];
    answers = [
      {status: 200, body: {projects: states.map(([fields]) => ({...summary, ...fields}))}},
    ];

    const [, ...lines] = (await runCli(['projects'])).split('\n');

    expect(lines.map(line => line.split(/ {2,}/).at(-1))).toEqual(states.map(([, text]) => text));
  });

  it('says when there are none', async () => {
    answers = [{status: 200, body: {projects: []}}];

    expect(await runCli(['projects'])).toBe('No projects yet.');
  });

  it('prints JSON with --json', async () => {
    answers = [{status: 200, body: {projects}}];

    expect(JSON.parse(await runCli(['projects', '--json']))).toEqual({projects});
  });
});

describe('sofa project export', () => {
  it('prints YAML that ends with one newline', async () => {
    answers = [{status: 200, body: LIFE}];

    expect(await runCli(['project', 'export', 'life'])).toBe(LIFE_YAML);
    expect(requests).toEqual([{method: 'GET', url: '/v1/projects/life'}]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    answers = [{status: 404, body: {error: {code: 'NOT_FOUND', message: 'Not here'}}}];

    await expect(runCli(['project', 'export', '../status?a#b'])).rejects.toThrow('Not here');
    expect(requests[0]?.url).toBe('/v1/projects/..%2Fstatus%3Fa%23b');
  });

  it.each(['.', '..'])('refuses the name %s', async name => {
    await expect(runCli(['project', 'export', name])).rejects.toThrow('Invalid name');
    expect(requests).toEqual([]);
  });
});

describe('sofa project new', () => {
  it('creates what the user writes in the editor', async () => {
    await useEditor({replace: ['memory: 1Gi', 'memory: 2Gi']});
    answers = [{status: 201, body: {...LIFE, name: 'work'}}];

    expect(await runCli(['project', 'new', 'work'], terminal)).toBe('Created project work');
    expect((await opened())[0]).toContain('\nname: work\n');
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/v1/projects',
        body: projectConfig({
          name: 'work',
          resources: {
            requests: {cpu: '100m', memory: '128Mi'},
            limits: {cpu: null, memory: '2Gi'},
            storage: '5Gi',
          },
        }),
      },
    ]);
  });

  it.each<Edit>([{}, {write: ''}, {write: ' \n'}])(
    'creates nothing when the editor does %j',
    async edit => {
      await useEditor(edit);

      expect(await runCli(['project', 'new'], terminal)).toBe('Aborted; no project created.');
      expect(requests).toEqual([]);
    },
  );

  it('opens the editor again with the same text after each error', async () => {
    const invalid = LIFE_YAML.replace('instructions', 'instruction');
    await useEditor({write: invalid}, {replace: ['\ninstruction', '\ninstructions']}, {}, {}, {});
    answers = [
      {status: 409, body: CONFLICT},
      {status: 503, body: UNAVAILABLE},
      {status: 0},
      {status: 201, body: LIFE},
    ];

    expect(await runCli(['project', 'new'], terminal)).toBe('Created project life');

    const [, ...reopened] = await opened();
    expect(reopened).toEqual([
      `# ! Invalid project:\n# !   instruction: Unknown field\n${invalid}`,
      `# ! ${apiUrl} refused the request: Project life already exists\n${LIFE_YAML}`,
      `# ! ${apiUrl} refused the request: The database is unavailable\n${LIFE_YAML}`,
      `# ! Cannot reach ${apiUrl}/v1/projects. Check that Tailscale is connected\n${LIFE_YAML}`,
    ]);
    expect(questions).toHaveLength(4);
    expect(questions[0]).toBe('Invalid project:\n  instruction: Unknown field\nEdit again?');
  });

  it('fails when the user does not want to fix an error', async () => {
    await useEditor({write: 'name: Life'});
    terminal = {...terminal, confirm: () => Promise.resolve(false)};

    const run = runCli(['project', 'new'], terminal);

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow('Your changes were not saved');
  });

  it('refuses an invalid name before opening the editor', async () => {
    await expect(runCli(['project', 'new', 'My Life'], terminal)).rejects.toThrow(
      /^Invalid project name: Must be/,
    );
  });
});

describe('sofa project edit', () => {
  it('saves what the user changes', async () => {
    await useEditor({replace: ['Be brief.', 'Be nice.']});
    answers = [
      {status: 200, body: LIFE},
      {status: 200, body: LIFE},
    ];

    expect(await runCli(['project', 'edit', 'life'], terminal)).toBe('Updated project life');
    expect(await opened()).toEqual([LIFE_YAML]);
    expect(requests).toEqual([
      {method: 'GET', url: '/v1/projects/life'},
      {
        method: 'PUT',
        url: '/v1/projects/life',
        body: projectConfig({name: 'life', instructions: 'Be nice.\n'}),
      },
    ]);
  });

  it('sends nothing when nothing changed', async () => {
    await useEditor({});
    answers = [{status: 200, body: LIFE}];

    expect(await runCli(['project', 'edit', 'life'], terminal)).toBe('No changes made.');
    expect(requests).toHaveLength(1);
  });

  it('sends nothing when the user undoes a refused change', async () => {
    await useEditor({replace: ['brief', 'nice']}, {replace: ['nice', 'brief']});
    answers = [
      {status: 200, body: LIFE},
      {status: 400, body: VALIDATION_ERROR},
    ];

    expect(await runCli(['project', 'edit', 'life'], terminal)).toBe('No changes made.');
    expect((await opened())[1]).toContain('# !   repos.0.name: Too rude\nname: life\n');
    expect(requests).toHaveLength(2);
  });

  it('fails when the editor does', async () => {
    await useEditor({replace: ['brief', 'nice'], exitCode: 1});
    answers = [{status: 200, body: LIFE}];

    const run = runCli(['project', 'edit', 'life'], terminal);

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow('Nothing was saved');
    expect(requests).toHaveLength(1);
  });

  it('suggests setting $EDITOR when it does not exist', async () => {
    vi.stubEnv('VISUAL', '');
    vi.stubEnv('EDITOR', 'missing-editor --wait');
    answers = [{status: 200, body: LIFE}];

    await expect(runCli(['project', 'edit', 'life'], terminal)).rejects.toThrow(
      'Cannot start the editor "missing-editor". Set $VISUAL or $EDITOR',
    );
  });
});

describe('sofa project rm', () => {
  it('deletes the project', async () => {
    answers = [{status: 204}];

    expect(await runCli(['project', 'rm', 'life'])).toBe('Removed project life');
    expect(requests).toEqual([{method: 'DELETE', url: '/v1/projects/life'}]);
  });

  it('prints why the API refuses', async () => {
    const message = 'Project life still has workspaces. Remove them first: taxes';
    answers = [{status: 409, body: {error: {code: 'PROJECT_HAS_WORKSPACES', message}}}];

    await expect(runCli(['project', 'rm', 'life'])).rejects.toThrow(message);
  });

  it.each(['Welcome', null])('fails when a server that is not Sofa answers %j', async body => {
    answers = [{status: 200, body}];

    await expect(runCli(['project', 'rm', 'life'])).rejects.toThrow(
      'did not answer like a Sofa API',
    );
  });
});

describe('--file', () => {
  beforeEach(() => {
    terminal = {...terminal, isInteractive: false};
  });

  it.each([
    ['new', 'POST', '/v1/projects', 'Created project life'],
    ['edit', 'PUT', '/v1/projects/life', 'Updated project life'],
  ])('is used by %s', async (action, method, url, output) => {
    const path = await writeYaml(LIFE_YAML);
    answers = [{status: 200, body: LIFE}];

    expect(await runCli(['project', action, 'life', '--file', path], terminal)).toBe(output);
    const body = projectConfig({name: 'life', instructions: 'Be brief.\n'});
    expect(requests).toEqual([{method, url, body}]);
  });

  it('reads stdin with -', async () => {
    terminal = {...terminal, readInput: () => Promise.resolve(LIFE_YAML)};
    answers = [{status: 201, body: LIFE}];

    expect(await runCli(['project', 'new', '-f', '-'], terminal)).toBe('Created project life');
  });

  it('can have no name when the command has one', async () => {
    const path = await writeYaml(LIFE_YAML.replace('name: life\n', ''));
    answers = [{status: 201, body: LIFE}];

    await runCli(['project', 'new', 'life', '--file', path], terminal);

    expect(requests[0]?.body).toMatchObject({name: 'life', resources: RESOURCES});
  });

  it.each(['new', 'edit'])('must have the same name as %s', async action => {
    const path = await writeYaml(LIFE_YAML);

    await expect(runCli(['project', action, 'work', '--file', path], terminal)).rejects.toThrow(
      'The file describes the project life, not work',
    );
    expect(requests).toEqual([]);
  });

  it('prints the invalid fields', async () => {
    const path = await writeYaml(`${LIFE_YAML}previews: [{name: web, port: 0}]\nrepo: []`);

    await expect(runCli(['project', 'new', '--file', path], terminal)).rejects.toThrow(
      /^Invalid project:\n {2}previews\.0\.port: .+\n {2}repo: Unknown field$/,
    );
  });

  it('prints the invalid fields the API reports, without trying again', async () => {
    const path = await writeYaml(LIFE_YAML);
    answers = [{status: 400, body: VALIDATION_ERROR}];

    await expect(runCli(['project', 'edit', 'life', '--file', path], terminal)).rejects.toThrow(
      'Invalid project\n  repos.0.name: Too rude',
    );
    expect(requests).toHaveLength(1);
    expect(questions).toEqual([]);
  });

  it('must exist', async () => {
    const run = runCli(['project', 'new', '--file', '/missing.yaml'], terminal);

    await expect(run).rejects.toThrow('Cannot read /missing.yaml');
  });

  it.each([
    ['project', 'new'],
    ['project', 'edit', 'life'],
  ])('is suggested to %s %s without a terminal', async (...args) => {
    await expect(runCli(args, terminal)).rejects.toThrow(/--file/);
    expect(requests).toEqual([]);
  });
});

it.each([
  [['project'], /^Unknown command: project\./],
  [['project', 'remove', 'life'], /^Unknown command: project remove/],
  [['project', 'rm'], /^Give the name of a project/],
  [['project', 'rm', 'life', 'work'], /^Too many arguments: work/],
  [['project', 'rm', 'life', '--json'], /--json/],
  [['project', 'edit'], /^Give the name/],
  [['project', 'export', 'life', 'work'], /^Too many arguments: work/],
  [['project', 'export', 'life', '--json'], /--json/],
  [['project', 'export', 'life', '--file', 'a'], /--file/],
  [['projects', '--file', 'a'], /--file/],
])('rejects the arguments %j', async (args, message) => {
  await expect(runCli(args, terminal)).rejects.toThrow(message);
  expect(requests).toEqual([]);
});
