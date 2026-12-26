import type {Project} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type Answer, type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {projectConfig} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import {PartialFailureError} from './cli-error.ts';

const sleep = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('node:timers/promises', () => ({setTimeout: sleep}));

const BEFORE = '2026-12-24T03:10:00.000Z';
const AFTER = '2026-12-25T03:10:00.000Z';
const QUEUED: Project = {
  ...projectConfig({name: 'watch_club', setupCommand: 'make'}),
  id: '0197f3a0-0000-7000-8000-000000000000',
  preparedAt: BEFORE,
  prepareError: 'Failed last night',
  prepareState: 'queued',
  createdAt: BEFORE,
  updatedAt: BEFORE,
};
const RUNNING: Project = {...QUEUED, prepareState: 'running'};
const PREPARED: Project = {
  ...QUEUED,
  prepareState: 'idle',
  preparedAt: AFTER,
  prepareError: null,
};
const REQUEST = 'POST /v1/projects/watch_club/prepare';
const POLL = 'GET /v1/projects/watch_club';

let api: FakeApi;

beforeEach(async () => {
  sleep.mockClear();
  api = await startFakeApi();
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  api.close();
  vi.unstubAllEnvs();
});

function prepare(...args: string[]): Promise<string> {
  return runCli(['prepare', 'watch_club', ...args]);
}

/** Makes the API answer the request with a project, and each poll with the next answer. */
function serve(requested: Project, ...polls: Array<Project | Answer>): void {
  api.answer = request => {
    const answer = request === REQUEST ? requested : polls.shift();
    if (answer === undefined) {
      return refusal(404, 'Unexpected request');
    }
    return Array.isArray(answer) ? answer : [request === REQUEST ? 202 : 200, answer];
  };
}

describe('sofa prepare', () => {
  it('queues a prepare', async () => {
    serve(QUEUED);

    expect(await prepare()).toBe('Queued prepare for watch_club');
    expect(api.requests).toEqual([REQUEST]);
    expect(api.bodies).toEqual([{fresh: false}]);
  });

  it('asks for a fresh copy', async () => {
    serve(QUEUED);

    await prepare('--fresh');

    expect(api.bodies).toEqual([{fresh: true}]);
  });

  it('says that one runs already', async () => {
    serve(RUNNING);

    expect(await prepare()).toBe('Prepare is already running for watch_club');
  });

  it('prints JSON', async () => {
    serve(QUEUED);

    expect(JSON.parse(await prepare('--json'))).toEqual(QUEUED);
  });

  it('shows why the API refuses', async () => {
    api.answer = () => refusal(409, 'Project watch_club is paused');

    await expect(prepare('--wait')).rejects.toThrow('Project watch_club is paused');
  });

  it('needs one project', async () => {
    await expect(runCli(['prepare'])).rejects.toThrow('Give the name of a project');
    await expect(prepare('other')).rejects.toThrow('Too many arguments: other');
    await expect(prepare('--all')).rejects.toThrow('does not take --all');
    expect(api.requests).toEqual([]);
  });

  it('encodes the name, so it cannot request another path', async () => {
    await expect(runCli(['prepare', '../a?b'])).rejects.toThrow('Not found');

    expect(api.requests).toEqual(['POST /v1/projects/..%2Fa%3Fb/prepare']);
  });
});

describe('sofa prepare --wait', () => {
  it('waits until the copy is ready', async () => {
    serve(QUEUED, QUEUED, RUNNING, PREPARED);

    expect(await prepare('--wait')).toBe(`Prepared watch_club (${AFTER})`);
    expect(api.requests).toEqual([REQUEST, POLL, POLL, POLL]);
    expect(sleep.mock.calls).toEqual([[3_000], [3_000], [3_000]]);
  });

  it('prints the project as JSON', async () => {
    serve(QUEUED, PREPARED);

    expect(JSON.parse(await prepare('--wait', '--json'))).toEqual(PREPARED);
  });

  it('fails with the prepare, without control characters', async () => {
    const failed: Project = {...QUEUED, prepareState: 'idle', prepareError: 'Exit\u001b[31m 1'};
    serve(QUEUED, failed);

    await expect(prepare('--wait')).rejects.toThrow('Prepare failed for watch_club: Exit [31m 1');

    serve(QUEUED, failed);
    const error = await prepare('--wait', '--json').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PartialFailureError);
    expect(error instanceof PartialFailureError && JSON.parse(error.output)).toEqual(failed);
  });

  it('stops when the project is paused while the prepare is queued', async () => {
    serve(QUEUED, {...QUEUED, paused: true});

    await expect(prepare('--wait')).rejects.toThrow('Project watch_club was paused');
  });

  it('goes on when the project is paused while the prepare runs', async () => {
    serve(QUEUED, {...RUNNING, paused: true}, {...PREPARED, paused: true});

    expect(await prepare('--wait')).toBe(`Prepared watch_club (${AFTER})`);
  });

  it('fails when the project was edited, which stops the prepare', async () => {
    serve({...QUEUED, prepareError: null}, {...PREPARED, preparedAt: BEFORE});

    await expect(prepare('--wait')).rejects.toThrow('was stopped, as the project changed');
  });

  it('survives a restart of the API, but not the end of the project', async () => {
    serve(QUEUED, refusal(503, 'The database is unavailable'), RUNNING, PREPARED);
    expect(await prepare('--wait')).toBe(`Prepared watch_club (${AFTER})`);

    serve(QUEUED, refusal(404, 'Project watch_club not found'), PREPARED);
    await expect(prepare('--wait')).rejects.toThrow('Project watch_club not found');
  });

  it('gives up on an API that does not come back', async () => {
    serve(QUEUED, ...Array.from({length: 30}, () => refusal(503, 'Down')));

    await expect(prepare('--wait')).rejects.toThrow('Down');
    expect(api.requests).toHaveLength(1 + 21);
  });
});
