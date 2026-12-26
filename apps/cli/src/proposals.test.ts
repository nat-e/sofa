import type {Workspace, WorkspaceLink} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {workspacesCache} from './cache.ts';
import {runCli} from './cli.ts';

const PROPOSAL: Workspace = {
  ...WORKSPACE,
  id: '0197f3a0-0000-7000-8000-000000000001',
  name: 'fix-login',
  state: 'proposed',
  prompt: 'The login fails.\n\n\tFix it',
  proposalSummary: 'Fix the login',
  branches: [],
  links: [linkTo('12')],
  createdAt: '2026-12-25T09:00:00.000Z',
};

let api: FakeApi;

beforeEach(async () => {
  api = await startFakeApi();
  vi.stubEnv('SOFA_API_URL', api.url);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-25T10:00:00.000Z'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  api.close();
});

function linkTo(externalId: string): WorkspaceLink {
  return {
    id: externalId,
    workspaceId: '1',
    source: 'sentry',
    externalId,
    closedAt: null,
    createdAt: '2026-12-25T09:00:00.000Z',
  };
}

/** Makes `sofa ls` cache these workspaces, and then forgets its request. */
async function cache(workspaces: Workspace[]): Promise<void> {
  api.answer = () => [200, {workspaces}];
  await workspacesCache.fetch(api.url);
  api.requests.length = 0;
}

async function cached(): Promise<Workspace[] | undefined> {
  return (await workspacesCache.read(api.url))?.workspaces;
}

describe('sofa proposals', () => {
  it('lists the proposals, with the first link of each', async () => {
    const workspaces = [
      PROPOSAL,
      {...PROPOSAL, name: 'two', links: [linkTo('12'), linkTo('13'), linkTo('14')]},
      {...PROPOSAL, name: 'none', links: [], proposalSummary: 'x'.repeat(61)},
      {...PROPOSAL, name: 'tricky', links: [], proposalSummary: 'a\u001b[2Jb\nc'},
      {...PROPOSAL, name: 'old', links: [], proposalSummary: null},
    ];
    api.answer = () => [200, {workspaces}];

    expect(await runCli(['proposals'])).toMatchInlineSnapshot(`
      "NAME       PROJECT  LINK            SUMMARY                                                       AGE
      fix-login  life     sentry:12       Fix the login                                                 1h ago
      two        life     sentry:12 (+2)  Fix the login                                                 1h ago
      none       life     -               xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…  1h ago
      tricky     life     -               a [2Jb c                                                      1h ago
      old        life     -               -                                                             1h ago"
    `);
    expect(api.requests).toEqual(['GET /v1/workspaces?state=proposed']);
  });

  it('lists those of a project, also as JSON', async () => {
    api.answer = () => [200, {workspaces: [PROPOSAL]}];

    const output = await runCli(['proposals', '--project', 'life', '--json']);

    expect(JSON.parse(output)).toEqual({workspaces: [PROPOSAL]});
    expect(api.requests).toEqual(['GET /v1/workspaces?state=proposed&project=life']);
  });

  it('says when there are none', async () => {
    api.answer = () => [200, {workspaces: []}];

    expect(await runCli(['proposals'])).toBe('No proposals.');
  });

  it('shows all of one, with the commands to decide about it', async () => {
    api.answer = () => [200, {...PROPOSAL, links: [linkTo('12'), linkTo('13')]}];

    expect(await runCli(['proposals', 'fix-login'])).toBe(
      [
        'Name:     fix-login',
        'Project:  life',
        'State:    proposed',
        'Links:    sentry:12, sentry:13',
        'Summary:  Fix the login',
        'Prompt:',
        'The login fails.',
        '',
        '\tFix it',
        '',
        'Approve it with "sofa approve fix-login", or dismiss it with "sofa dismiss fix-login"',
      ].join('\n'),
    );
    expect(api.requests).toEqual(['GET /v1/workspaces/fix-login']);
  });

  it.each(['queued', 'running', 'archived'] as const)(
    'shows no commands for one that is %s',
    async state => {
      api.answer = () => [
        200,
        {...PROPOSAL, state, links: [], prompt: null, proposalSummary: null},
      ];

      expect(await runCli(['proposals', 'fix-login'])).toBe(
        [
          'Name:     fix-login',
          'Project:  life',
          `State:    ${state}`,
          'Links:    -',
          'Summary:  -',
          'Prompt:',
          '-',
        ].join('\n'),
      );
    },
  );

  it('never lets a proposal command the terminal', async () => {
    const tricky =
      'a\u001b[31mb\u001b]0;title\u0007c\u001b]8;;https://a.b\u001b\\d\u009b2Je\rf\u0000g\u007fh\u001bi\n\tj';
    api.answer = () => [
      200,
      {...PROPOSAL, prompt: tricky, proposalSummary: tricky, links: [linkTo(tricky)]},
    ];

    const output = await runCli(['proposals', 'fix-login']);

    expect(output.replaceAll(/[\n\t]/g, '')).not.toMatch(/\p{Cc}/u);
    expect(output).not.toContain('title');
    expect(output).toContain('Prompt:\nabcdefgh');
    expect(output).toContain('\n\tj');
  });

  it('prints one as JSON', async () => {
    api.answer = () => [200, PROPOSAL];

    expect(JSON.parse(await runCli(['proposals', 'fix-login', '--json']))).toEqual(PROPOSAL);
  });

  it.each([
    [['fix-login', '--project', 'life'], 'Give a workspace or --project, not both'],
    [['fix-login', 'other'], 'Too many arguments'],
    [['--all'], 'does not take --all'],
  ])('refuses %j', async (args, message) => {
    await expect(runCli(['proposals', ...args])).rejects.toThrow(message);
    expect(api.requests).toEqual([]);
  });
});

describe('sofa approve', () => {
  const approved: Workspace = {
    ...PROPOSAL,
    state: 'queued',
    branches: [{repo: 'notes', branch: 'sofa/fix-login'}],
  };

  it('queues the workspace, and keeps it in the cache', async () => {
    await cache([PROPOSAL, WORKSPACE]);
    api.answer = () => [200, approved];

    expect(await runCli(['approve', 'fix-login'])).toBe(
      [
        'Approved workspace fix-login',
        'State:    queued',
        'Project:  life',
        'Branch:   sofa/fix-login (notes)',
        'Link:     12 (sentry)',
      ].join('\n'),
    );
    expect(JSON.parse(await runCli(['approve', 'fix-login', '--json']))).toEqual(approved);

    const request = 'POST /v1/workspaces/fix-login/approve';
    expect(api.requests).toEqual([request, request]);
    expect(await cached()).toEqual([approved, WORKSPACE]);
  });
});

describe('sofa dismiss', () => {
  it('archives the workspace, and takes it out of the cache', async () => {
    const dismissed: Workspace = {...PROPOSAL, state: 'archived', links: []};
    await cache([PROPOSAL, WORKSPACE]);
    api.answer = () => [200, dismissed];

    expect(await runCli(['dismiss', 'fix-login'])).toBe('Dismissed proposal fix-login');
    expect(JSON.parse(await runCli(['dismiss', 'fix-login', '--json']))).toEqual(dismissed);

    const request = 'POST /v1/workspaces/fix-login/dismiss';
    expect(api.requests).toEqual([request, request]);
    expect(await cached()).toEqual([WORKSPACE]);
  });
});

describe.each(['approve', 'dismiss'])('sofa %s', command => {
  it('needs one workspace', async () => {
    await expect(runCli([command])).rejects.toThrow('Give the name of a workspace');
    await expect(runCli([command, 'a', 'b'])).rejects.toThrow('Too many arguments: b');
    expect(api.requests).toEqual([]);
  });

  it('says why the API refuses it, and leaves the cache', async () => {
    await cache([WORKSPACE]);
    api.answer = () => refusal(409, 'Workspace taxes is running, not proposed');

    await expect(runCli([command, 'taxes'])).rejects.toThrow('is running, not proposed');
    expect(await cached()).toEqual([WORKSPACE]);
  });
});

it.each(['queued', 'running'] as const)('nobody can attach to a triage that is %s', async state => {
  const triage: Workspace = {...WORKSPACE, name: 'triage-bug-0a1b2c3d', kind: 'triage', state};
  api.answer = () => [200, triage];

  await expect(runCli(['attach', 'triage-bug-0a1b2c3d'], TERMINAL)).rejects.toThrow(
    'Workspace triage-bug-0a1b2c3d is a triage, which nobody can attach to',
  );
  expect(api.requests).toEqual(['GET /v1/workspaces/triage-bug-0a1b2c3d']);
});
