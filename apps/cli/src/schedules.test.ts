import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Schedule, Workspace} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {workspacesCache} from './cache.ts';
import {runCli} from './cli.ts';
import type {Terminal} from './terminal.ts';
import {unattachableReason} from './workspaces.ts';

const STUCK: Schedule = {
  id: '0197f3a0-0000-7000-8000-000000000001',
  project: 'media',
  name: 'stuck',
  cron: '0 9 * * *',
  timeZone: 'Europe/Paris',
  prompt: 'Look for stuck downloads',
  paused: false,
  failuresInARow: 0,
  lastRunAt: '2026-12-25T08:00:01.000Z',
  createdAt: '2026-12-24T10:00:00.000Z',
  updatedAt: '2026-12-25T08:00:01.000Z',
};
const TAXES: Schedule = {
  ...STUCK,
  id: '0197f3a0-0000-7000-8000-000000000002',
  project: 'life',
  name: 'taxes',
  timeZone: 'UTC',
  paused: true,
  failuresInARow: 3,
  lastRunAt: null,
};
const OTHER_STUCK: Schedule = {
  ...STUCK,
  id: '0197f3a0-0000-7000-8000-000000000003',
  project: 'life',
};
const JOB: Workspace = {...WORKSPACE, name: 'stuck-0a1b2c3d', kind: 'job', state: 'queued'};
const PATH = `/v1/schedules/${STUCK.id}`;

let api: FakeApi;
let directory: string;
let schedules: Schedule[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
  schedules = [TAXES, STUCK];
  api = await startFakeApi();
  api.answer = request => {
    const [method = '', url = ''] = request.split(' ');
    if (method === 'GET' && url.startsWith('/v1/schedules?project=')) {
      const project = url.split('=')[1];
      return [200, {schedules: schedules.filter(schedule => schedule.project === project)}];
    }
    if (request === 'GET /v1/schedules') {
      return [200, {schedules}];
    }
    if (request === 'GET /v1/workspaces') {
      return [200, {workspaces: []}];
    }
    if (request === `POST ${PATH}/run`) {
      return [201, JOB];
    }
    return url === '/v1/schedules' || url.startsWith(PATH)
      ? [200, STUCK]
      : refusal(404, 'Not found');
  };
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  api.close();
  await rm(directory, {recursive: true});
});

function run(...args: string[]): Promise<string> {
  return runCli(['schedules', ...args], TERMINAL);
}

/** Sets $VISUAL to an editor that writes this text, and keeps the text it opened. */
async function useEditor(text: string): Promise<() => Promise<string>> {
  const script = join(directory, 'editor.sh');
  await writeFile(join(directory, 'new'), text);
  await writeFile(
    script,
    `cat "$1" > '${directory}/opened'; cat '${directory}/new' > "$1"; echo "$1" > '${directory}/path'`,
  );
  vi.stubEnv('VISUAL', `sh '${script}'`);
  return () => readFile(join(directory, 'opened'), 'utf8');
}

describe('sofa schedules', () => {
  it.each([[], ['list']])('prints a table with the arguments %j', async (...args) => {
    expect(await run(...args)).toMatchInlineSnapshot(`
      "PROJECT  NAME   CRON       TZ            FAILURES  PAUSED  LAST RUN
      life     taxes  0 9 * * *  UTC           3         yes     -
      media    stuck  0 9 * * *  Europe/Paris  0         no      2026-12-25 08:00"
    `);
  });

  it('lists those of a project, as JSON', async () => {
    expect(JSON.parse(await run('--project', 'media', '--json'))).toEqual({schedules: [STUCK]});
    expect(await run('list', '--project', 'missing')).toBe('No schedules.');
    expect(api.requests).toEqual([
      'GET /v1/schedules?project=media',
      'GET /v1/schedules?project=missing',
    ]);
  });
});

describe('the schedule of a command', () => {
  it.each(['stuck', 'media/stuck', STUCK.id])('can be given as %s', async ref => {
    expect(await run('pause', ref)).toBe('Paused schedule media/stuck');

    expect(api.requests.at(-1)).toBe(`POST ${PATH}/pause`);
  });

  it('is not looked up by its ID', async () => {
    await run('resume', STUCK.id);

    expect(api.requests).toEqual([`POST ${PATH}/resume`]);
  });

  it('must not be ambiguous', async () => {
    schedules = [OTHER_STUCK, TAXES, STUCK];

    await expect(run('rm', 'stuck')).rejects.toThrow(
      'Several projects have a schedule stuck. Choose one: life/stuck, media/stuck',
    );
    expect(await run('rm', 'media/stuck')).toBe('Removed schedule media/stuck');
  });

  it.each(['missing', 'life/stuck', 'media/stuck/more', 'missing/stuck'])(
    'must exist, unlike %s',
    async ref => {
      await expect(run('run', ref)).rejects.toThrow(`Schedule ${ref} not found`);
      expect(api.requests).toHaveLength(1);
    },
  );
});

describe('sofa schedules new', () => {
  const args = ['new', 'media', 'stuck', '--cron', '0 9 * * *'];
  const request = {project: 'media', name: 'stuck', cron: '0 9 * * *', timeZone: 'UTC'};

  it('creates a schedule with the prompt of an option', async () => {
    const output = await run(...args, '--tz', 'Europe/Paris', '--prompt', 'Look');

    expect(output).toBe('Created schedule media/stuck');
    expect(api.requests).toEqual(['POST /v1/schedules']);
    expect(api.bodies).toEqual([{...request, timeZone: 'Europe/Paris', prompt: 'Look'}]);
  });

  it('reads the prompt from a file or the standard input', async () => {
    const path = join(directory, 'prompt.md');
    await writeFile(path, 'From a file\n');
    const terminal: Terminal = {
      ...TERMINAL,
      isInteractive: false,
      readInput: () => Promise.resolve('From stdin'),
    };

    expect(JSON.parse(await run(...args, '--file', path, '--json'))).toEqual(STUCK);
    await runCli(['schedules', ...args, '-f', '-'], terminal);

    expect(api.bodies).toEqual([
      {...request, prompt: 'From a file\n'},
      {...request, prompt: 'From stdin'},
    ]);
    await expect(run(...args, '--file', join(directory, 'missing'))).rejects.toThrow('Cannot read');
  });

  it('opens an editor without a prompt', async () => {
    const opened = await useEditor('# Look\n\nfor downloads\n');

    expect(await run(...args)).toBe('Created schedule media/stuck');

    expect(await opened()).toBe('');
    expect(await readFile(join(directory, 'path'), 'utf8')).toMatch(/\/prompt\.md\n$/);
    expect(api.bodies).toEqual([{...request, prompt: '# Look\n\nfor downloads\n'}]);
  });

  it.each(['', ' \n'])('creates nothing when the prompt is %j', async text => {
    await useEditor(text);

    expect(await run(...args)).toBe('Aborted; no schedule created.');
    expect(api.requests).toEqual([]);
  });

  it('needs a prompt without a terminal', async () => {
    const terminal: Terminal = {...TERMINAL, isInteractive: false};

    await expect(runCli(['schedules', ...args], terminal)).rejects.toThrow(
      'Pass the prompt with --prompt <text> or --file <path>',
    );
  });

  it('says what the API refuses', async () => {
    const details = [{path: 'cron', message: 'Must match a date that exists'}];
    api.answer = () => [
      400,
      {error: {code: 'VALIDATION_ERROR', message: 'Invalid schedule', details}},
    ];

    await expect(run(...args, '--prompt', 'Look')).rejects.toThrow(
      /Invalid schedule\n {2}cron: Must match a date that exists$/,
    );
  });
});

describe('sofa schedules edit', () => {
  it('changes only what the options give', async () => {
    expect(await run('edit', 'stuck', '--cron', '0 8 * * *')).toBe('Updated schedule media/stuck');
    await run('edit', STUCK.id, '--name', 'later', '--tz', 'UTC', '--prompt', 'Else', '--json');

    expect(api.bodies).toEqual([
      {cron: '0 8 * * *'},
      {name: 'later', timeZone: 'UTC', prompt: 'Else'},
    ]);
    expect(api.requests.at(-1)).toBe(`PUT ${PATH}`);
  });

  it('opens an editor without options', async () => {
    const opened = await useEditor('name: stuck\ncron: 0 8 * * 1-5\nprompt: Else\n');

    expect(await run('edit', 'stuck')).toBe('Updated schedule media/stuck');

    expect(await opened()).toBe(
      'name: stuck\ncron: 0 9 * * *\ntimeZone: Europe/Paris\nprompt: Look for stuck downloads\n',
    );
    expect(api.bodies).toEqual([{name: 'stuck', cron: '0 8 * * 1-5', prompt: 'Else'}]);
  });

  it('changes nothing if the user does not, or writes something invalid', async () => {
    vi.stubEnv('VISUAL', 'true');
    expect(await run('edit', 'stuck')).toBe('No changes made.');

    await useEditor('cron: daily');
    const questions: string[] = [];
    const terminal: Terminal = {
      ...TERMINAL,
      confirm(question) {
        questions.push(question);
        return Promise.resolve(false);
      },
    };
    await expect(runCli(['schedules', 'edit', 'stuck'], terminal)).rejects.toThrow('not saved');
    expect(questions).toEqual([
      expect.stringMatching(/^Invalid schedule:\n {2}cron: Must have 5 fields/),
    ]);
    expect(api.bodies).toEqual([]);
  });

  it('needs options without a terminal', async () => {
    const terminal: Terminal = {...TERMINAL, isInteractive: false};

    await expect(runCli(['schedules', 'edit', STUCK.id], terminal)).rejects.toThrow(
      'Pass the changes as options',
    );
  });
});

it.each([
  ['pause', 'Paused', `POST ${PATH}/pause`],
  ['resume', 'Resumed', `POST ${PATH}/resume`],
  ['rm', 'Removed', `DELETE ${PATH}`],
])('sofa schedules %s prints the schedule', async (action, verb, request) => {
  expect(await run(action, STUCK.id)).toBe(`${verb} schedule media/stuck`);
  expect(JSON.parse(await run(action, STUCK.id, '--json'))).toEqual(STUCK);

  expect(api.requests).toEqual([request, request]);
});

describe('sofa schedules run', () => {
  it('prints the new workspace, and adds it to the cache', async () => {
    await runCli(['ls']);

    expect(await run('run', 'stuck')).toBe(
      'Created workspace stuck-0a1b2c3d\nState:    queued\nProject:  life\nBranch:   sofa/taxes (notes)',
    );
    expect(JSON.parse(await run('run', STUCK.id, '--json'))).toEqual(JOB);

    expect((await workspacesCache.read(api.url))?.workspaces).toEqual([JOB]);
  });

  it('says why the job cannot start', async () => {
    api.answer = () => refusal(409, 'Schedule stuck is already running');

    await expect(run('run', STUCK.id)).rejects.toThrow('Schedule stuck is already running');
  });
});

it.each([
  ['queued', 'Workspace stuck-0a1b2c3d is a scheduled job, which nobody can attach to'],
  ['running', 'Workspace stuck-0a1b2c3d is a scheduled job, which nobody can attach to'],
  ['failed', 'Workspace stuck-0a1b2c3d failed: Pi failed\nRemove it with "sofa rm stuck-0a1b2c3d"'],
  ['archived', 'Workspace stuck-0a1b2c3d was removed'],
] as const)('nobody can attach to a job that is %s', (state, reason) => {
  expect(unattachableReason({...JOB, state, failureReason: 'Pi failed'})).toBe(reason);
});
