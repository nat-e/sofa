import type {InboxItem} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {type FakeApi, startFakeApi} from '../test/fake-api.ts';
import {runCli} from './cli.ts';
import {spawnSelf} from './self-spawn.ts';

const NOW = '2026-12-25T10:00:00.000Z';

const WAITING: InboxItem = {
  kind: 'workspace_waiting',
  id: '0197f3a0-0000-7000-8000-000000000001',
  name: 'taxes',
  project: 'life',
  workspaceKind: 'task',
  detail: 'Which year?',
  since: '2026-12-25T09:55:00.000Z',
};

let api: FakeApi;
let items: InboxItem[];

beforeEach(async () => {
  items = [];
  api = await startFakeApi();
  api.answer = () => [200, {items}];
  vi.stubEnv('SOFA_API_URL', api.url);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  api.close();
});

/** Returns the cells of the first item that `sofa inbox` prints. */
async function printedCells(item: Partial<InboxItem>): Promise<string[]> {
  items = [{...WAITING, ...item}];
  const [, line = ''] = (await runCli(['inbox'])).split('\n');
  return line.split(/ {2,}/);
}

it('says when nothing needs the user', async () => {
  expect(await runCli(['inbox'])).toBe('Inbox is empty.');
  expect(api.requests).toEqual(['GET /v1/inbox']);
});

it('prints every kind of item, with the command that deals with it', async () => {
  const other = {workspaceKind: null, detail: '3 failures in a row'};
  items = [
    {
      ...WAITING,
      kind: 'provider_login',
      id: 'openai',
      name: 'openai',
      project: null,
      workspaceKind: null,
      detail: null,
      since: NOW,
    },
    WAITING,
    {...WAITING, kind: 'workspace_failed', detail: 'Out of memory'},
    {...WAITING, kind: 'workspace_proposed', name: 'login', workspaceKind: 'triage'},
    {...WAITING, ...other, kind: 'prepare_failed', name: 'life', detail: 'npm failed'},
    {...WAITING, ...other, kind: 'schedule_paused', name: 'nightly'},
    {...WAITING, ...other, kind: 'rule_paused', name: 'sentry/issue'},
  ];

  expect(await runCli(['inbox'])).toMatchInlineSnapshot(`
    "KIND                NAME          PROJECT  DETAIL               SINCE     ACTION
    provider_login      openai        -        -                    just now  sofa login openai
    workspace_waiting   taxes         life     Which year?          5m ago    sofa attach taxes
    workspace_failed    taxes         life     Out of memory        5m ago    sofa retry taxes
    workspace_proposed  login         life     Which year?          5m ago    sofa approve login
    prepare_failed      life          life     npm failed           5m ago    sofa prepare life
    schedule_paused     nightly       life     3 failures in a row  5m ago    sofa schedules resume life/nightly
    rule_paused         sentry/issue  life     3 failures in a row  5m ago    sofa rules resume 0197f3a0-0000-7000-8000-000000000001"
  `);
});

it.each([
  ['task', 'sofa retry taxes'],
  ['desk', 'sofa retry taxes'],
  [null, 'sofa retry taxes'],
  ['job', 'sofa rm taxes'],
  ['triage', 'sofa rm taxes'],
] as const)('suggests for a failed %s: %s', async (workspaceKind, action) => {
  const cells = await printedCells({kind: 'workspace_failed', workspaceKind});

  expect(cells.at(-1)).toBe(action);
});

it.each([
  ['2026-12-25T10:00:59.000Z', 'just now'],
  ['2026-12-25T10:01:00.000Z', 'just now'],
  ['2026-12-25T10:01:00.001Z', '2026-12-25'],
  ['2027-01-02T23:59:00.000Z', '2027-01-02'],
  ['2026-12-25T09:59:00.001Z', 'just now'],
  ['2026-12-25T09:59:00.000Z', '1m ago'],
  ['2026-12-25T09:00:00.001Z', '59m ago'],
  ['2026-12-25T09:00:00.000Z', '1h ago'],
  ['2026-12-24T10:00:00.001Z', '23h ago'],
  ['2026-12-24T10:00:00.000Z', '1d ago'],
  ['2026-11-25T10:00:00.000Z', '30d ago'],
])('prints the time %s as "%s"', async (since, age) => {
  expect((await printedCells({since}))[4]).toBe(age);
});

it.each([
  ['x'.repeat(60), 'x'.repeat(60)],
  ['x'.repeat(61), `${'x'.repeat(59)}…`],
  ['🦀'.repeat(61), `${'🦀'.repeat(59)}…`],
  [`${'x'.repeat(59)}\r\n`, `${'x'.repeat(59)}`],
])('prints the detail %j as %j', async (detail, printed) => {
  expect((await printedCells({detail}))[3]).toBe(printed);
});

it('prints no control characters', async () => {
  const text = 'a\u001b[2J\nb\u0085c';
  items = [
    {...WAITING, id: text, name: text, project: text, detail: text},
    {...WAITING, kind: 'schedule_paused', name: text, project: text},
    {...WAITING, kind: 'rule_paused', id: text},
  ];

  const lines = (await runCli(['inbox'])).split('\n');

  expect(lines).toHaveLength(4);
  expect(lines.join('')).not.toMatch(/\p{Cc}/u);
  expect(lines[1]).toContain('a [2J b c');
});

it('prints JSON with --json', async () => {
  items = [WAITING];

  expect(JSON.parse(await runCli(['inbox', '--json']))).toEqual({items: [WAITING]});
});

it('never prints an old answer', async () => {
  items = [WAITING];
  await runCli(['inbox']);

  items = [];
  expect(await runCli(['inbox'])).toBe('Inbox is empty.');
  api.answer = () => [503, {}];
  await expect(runCli(['inbox'])).rejects.toThrow('HTTP 503');

  expect(api.requests).toHaveLength(3);
  expect(spawnSelf).not.toHaveBeenCalled();
});

it.each([['--live'], ['--all'], ['taxes']])('refuses the argument %s', async argument => {
  await expect(runCli(['inbox', argument])).rejects.toThrow('See sofa --help');
  expect(api.requests).toEqual([]);
});
