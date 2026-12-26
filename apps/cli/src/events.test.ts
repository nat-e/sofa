import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {IngestEventResponse} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';

const RESULT: IngestEventResponse = {
  ok: true,
  outcome: 'no_match',
  workspaceId: null,
  ruleId: null,
  reason: null,
};

let api: FakeApi;
let result: IngestEventResponse;

beforeEach(async () => {
  result = RESULT;
  api = await startFakeApi();
  api.answer = request => {
    switch (request) {
      case 'POST /v1/events':
        return [200, result];
      case 'POST /v1/workspaces':
      case `GET /v1/workspaces/${WORKSPACE.id}`:
        return [200, WORKSPACE];
      default:
        return refusal(404, 'Not found');
    }
  };
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  vi.unstubAllEnvs();
  api.close();
});

function run(...args: string[]): Promise<string> {
  return runCli(args, TERMINAL);
}

describe('sofa event', () => {
  const args = ['event', 'custom', 'backup.failed', '--title', 'The backup failed'];
  const request = {source: 'custom', eventType: 'backup.failed', title: 'The backup failed'};

  it('sends an event with all that the options give', async () => {
    await run(...args);
    await run(
      ...args,
      ...['--project', 'life', '--link', 'nas', '--label', 'disk', '--label', 'nas'],
      ...['--body', 'Disk full', '--url', 'https://nas', '--author', 'cron', '--id', '1'],
    );

    expect(api.bodies).toEqual([
      {...request, labels: []},
      {
        ...request,
        project: 'life',
        externalId: 'nas',
        labels: ['disk', 'nas'],
        body: 'Disk full',
        url: 'https://nas',
        author: 'cron',
        eventId: '1',
      },
    ]);
  });

  it('reads the body from a file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
    try {
      const path = join(directory, 'log');
      await writeFile(path, 'Disk full\n');
      await run(...args, '--file', path);
    } finally {
      await rm(directory, {recursive: true});
    }

    expect(api.bodies).toEqual([{...request, labels: [], body: 'Disk full\n'}]);
  });

  it.each<[Partial<IngestEventResponse>, string]>([
    [{outcome: 'woke_workspace', workspaceId: WORKSPACE.id}, 'Woke workspace taxes'],
    [{outcome: 'messaged_workspace', workspaceId: WORKSPACE.id}, 'Messaged workspace taxes'],
    [
      {outcome: 'messaged_workspace', workspaceId: WORKSPACE.id, reason: 'wake_limit'},
      'Messaged workspace taxes (wake limit reached)',
    ],
    // Whose name the API does not tell
    [{outcome: 'woke_workspace', workspaceId: 'missing'}, 'Woke workspace missing'],
    [{outcome: 'queued_triage', workspaceId: WORKSPACE.id, ruleId: '1'}, 'Queued triage taxes'],
    [{outcome: 'matched_rule', ruleId: '1'}, 'Matched rule 1'],
    [{outcome: 'no_match'}, 'No open workspace or rule matches'],
    [{outcome: 'deduped'}, 'Ignored (deduped)'],
    [{outcome: 'ignored', reason: 'project_paused'}, 'Ignored (project_paused)'],
  ])('prints the result %j as a line', async (fields, line) => {
    result = {...RESULT, ...fields};

    expect(await run(...args)).toBe(line);
    expect(JSON.parse(await run(...args, '--json'))).toEqual(result);
  });
});

describe('sofa new --link', () => {
  it('links the workspace to a pull request, an issue or anything else', async () => {
    await run(
      ...['new', 'life', 'Fix', 'it', '--link', 'https://github.com/Nat-E/App/pull/42'],
      ...['--link', 'https://linear.app/kotor/issue/INF-75/react', '--link', 'sentry:6012'],
    );

    expect(api.bodies).toEqual([
      {
        project: 'life',
        prompt: 'Fix it',
        links: [
          {source: 'github', externalId: 'nat-e/app#42'},
          {source: 'linear', externalId: 'INF-75'},
          {source: 'sentry', externalId: '6012'},
        ],
      },
    ]);
  });

  it('prints the links', async () => {
    const link = {
      id: '0197f3a0-0000-7000-8000-000000000001',
      workspaceId: WORKSPACE.id,
      source: 'github',
      externalId: 'nat-e/app#42',
      closedAt: null,
      createdAt: '2026-12-25T10:00:00.000Z',
    };
    api.answer = () => [201, {...WORKSPACE, links: [link]}];

    expect(await run('new', 'life', '--link', 'github:nat-e/app#42')).toContain(
      '\nLink:     nat-e/app#42 (github)',
    );
  });

  it('refuses what it cannot read, before any request', async () => {
    await expect(run('new', 'life', '--link', 'nat-e/app#42')).rejects.toThrow(
      'Invalid link "nat-e/app#42"',
    );
    expect(api.requests).toEqual([]);
  });
});
