import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {EventRule} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import type {Terminal} from './terminal.ts';

const BUG: EventRule = {
  id: '0197f3a0-0000-7000-8000-000000000001',
  project: 'life',
  source: 'linear',
  eventType: 'issue.created',
  label: 'Bug',
  prompt: 'Look at it',
  paused: false,
  failuresInARow: 0,
  createdAt: '2026-12-24T10:00:00.000Z',
  updatedAt: '2026-12-25T08:00:01.000Z',
};
const ALERT: EventRule = {
  ...BUG,
  id: '0197f3a0-0000-7000-8000-000000000002',
  project: 'media',
  source: 'sentry',
  eventType: 'event_alert.triggered',
  label: null,
  paused: true,
  failuresInARow: 3,
};
const PATH = `/v1/event-rules/${BUG.id}`;
const REF = `rule ${BUG.id} (linear/issue.created with label Bug in life)`;

let api: FakeApi;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
  api = await startFakeApi();
  api.answer = request => {
    switch (request) {
      case 'GET /v1/event-rules':
        return [200, {eventRules: [BUG, ALERT]}];
      case 'GET /v1/event-rules?project=other':
        return [200, {eventRules: []}];
      default:
        return request === 'POST /v1/event-rules' || request.includes(PATH)
          ? [200, BUG]
          : refusal(404, 'Not found');
    }
  };
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  api.close();
  await rm(directory, {recursive: true});
});

function run(...args: string[]): Promise<string> {
  return runCli(['rules', ...args], TERMINAL);
}

/** Sets $VISUAL to an editor that writes this text, and returns what reads the text it opened. */
async function useEditor(text: string): Promise<() => Promise<string>> {
  const script = join(directory, 'editor.sh');
  await writeFile(join(directory, 'new'), text);
  await writeFile(script, `cat "$1" > '${directory}/opened'; cat '${directory}/new' > "$1"`);
  vi.stubEnv('VISUAL', `sh '${script}'`);
  return () => readFile(join(directory, 'opened'), 'utf8');
}

describe('sofa rules', () => {
  it.each([[], ['list']])('prints a table with the arguments %j', async (...args) => {
    expect(await run(...args)).toMatchInlineSnapshot(`
      "ID                                    PROJECT  SOURCE  EVENT                  LABEL  FAILURES  PAUSED
      0197f3a0-0000-7000-8000-000000000001  life     linear  issue.created          Bug    0         no
      0197f3a0-0000-7000-8000-000000000002  media    sentry  event_alert.triggered  -      3         yes"
    `);
  });

  it('lists those of a project, as JSON', async () => {
    expect(await run('--project', 'other')).toBe('No event rules.');
    expect(JSON.parse(await run('--json'))).toEqual({eventRules: [BUG, ALERT]});
  });
});

describe('sofa rules new', () => {
  const args = ['new', 'life', '--source', 'linear', '--event', 'issue.created'];
  const request = {project: 'life', source: 'linear', eventType: 'issue.created', label: null};

  it('creates a rule with the prompt of an option or a file', async () => {
    const path = join(directory, 'prompt.md');
    await writeFile(path, 'From a file\n');

    expect(await run(...args, '--label', 'Bug', '--prompt', 'Look')).toBe(`Created ${REF}`);
    expect(JSON.parse(await run(...args, '-f', path, '--json'))).toEqual(BUG);

    expect(api.bodies).toEqual([
      {...request, label: 'Bug', prompt: 'Look'},
      {...request, prompt: 'From a file\n'},
    ]);
  });

  it('opens an editor without a prompt, and creates nothing if it stays empty', async () => {
    const opened = await useEditor('Look\n');
    expect(await run(...args)).toBe(`Created ${REF}`);
    expect(await opened()).toBe('');
    expect(api.bodies).toEqual([{...request, prompt: 'Look\n'}]);

    await useEditor(' \n');
    expect(await run(...args)).toBe('Aborted; no event rule created.');
    expect(api.bodies).toHaveLength(1);
  });

  it('needs a prompt without a terminal', async () => {
    const terminal: Terminal = {...TERMINAL, isInteractive: false};

    await expect(runCli(['rules', ...args], terminal)).rejects.toThrow(
      'Pass the prompt with --prompt <text> or --file <path>',
    );
  });
});

describe('sofa rules edit', () => {
  it('changes only what the options give', async () => {
    expect(await run('edit', BUG.id, '--clear-label')).toBe(`Updated ${REF}`);
    await run('edit', BUG.id, '--source', 'github', '--event', 'pull_request.opened', '--json');
    await run('edit', BUG.id, '--label', 'chore', '--prompt', 'Else');

    expect(api.requests).toEqual(Array(3).fill(`PUT ${PATH}`));
    expect(api.bodies).toEqual([
      {label: null},
      {source: 'github', eventType: 'pull_request.opened'},
      {label: 'chore', prompt: 'Else'},
    ]);
  });

  it('opens an editor without options', async () => {
    const opened = await useEditor('label: null\nprompt: Else\n');

    expect(await run('edit', BUG.id)).toBe(`Updated ${REF}`);

    expect(await opened()).toBe(
      'source: linear\neventType: issue.created\nlabel: Bug\nprompt: Look at it\n',
    );
    expect(api.bodies).toEqual([{label: null, prompt: 'Else'}]);
  });

  it('changes nothing if the user does not, or writes something invalid', async () => {
    vi.stubEnv('VISUAL', 'true');
    expect(await run('edit', BUG.id)).toBe('No changes made.');

    await useEditor('source: gitlab');
    const questions: string[] = [];
    const terminal: Terminal = {
      ...TERMINAL,
      confirm(question) {
        questions.push(question);
        return Promise.resolve(false);
      },
    };
    await expect(runCli(['rules', 'edit', BUG.id], terminal)).rejects.toThrow('not saved');
    expect(questions).toEqual([expect.stringMatching(/^Invalid event rule:\n {2}source: /)]);
    expect(api.bodies).toEqual([]);
  });
});

it.each([
  ['pause', 'Paused', `POST ${PATH}/pause`],
  ['resume', 'Resumed', `POST ${PATH}/resume`],
  ['rm', 'Removed', `DELETE ${PATH}`],
])('sofa rules %s prints the rule', async (action, verb, request) => {
  expect(await run(action, BUG.id)).toBe(`${verb} ${REF}`);
  expect(JSON.parse(await run(action, BUG.id, '--json'))).toEqual(BUG);

  expect(api.requests).toEqual([request, request]);
});

it('says that a rule is missing', async () => {
  await expect(run('rm', ALERT.id)).rejects.toThrow('Not found');
});
