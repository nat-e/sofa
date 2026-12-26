import type {Project} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {runCli} from './cli.ts';

const LIFE: Project = {
  id: '0197f3a0-0000-7000-8000-000000000001',
  name: 'life',
  size: 'small',
  setupCommand: null,
  devCommand: null,
  instructions: null,
  secretName: null,
  readToolsUrl: null,
  writeToolsUrl: null,
  maxWorkspaces: null,
  paused: true,
  repos: [],
  services: [],
  previews: [],
  preparedAt: null,
  prepareError: null,
  prepareState: 'idle',
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

let api: FakeApi;

beforeEach(async () => {
  api = await startFakeApi();
  api.answer = request =>
    request.startsWith('POST /v1/projects/life/')
      ? [200, LIFE]
      : refusal(404, 'Project missing not found');
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  vi.unstubAllEnvs();
  api.close();
});

describe.each([
  ['pause', 'Paused'],
  ['resume', 'Resumed'],
])('sofa %s', (command, verb) => {
  it('changes the project that it gets', async () => {
    expect(await runCli([command, 'life'])).toBe(`${verb} project life`);
    expect(JSON.parse(await runCli([command, 'life', '--json']))).toEqual(LIFE);

    const request = `POST /v1/projects/life/${command}`;
    expect(api.requests).toEqual([request, request]);
  });

  it.each([[], ['']])('needs a project: %j', async (...names) => {
    await expect(runCli([command, ...names])).rejects.toThrow(/^Give the name of a project/);
    expect(api.requests).toEqual([]);
  });

  it('says that a project is missing, and refuses names that change the path', async () => {
    await expect(runCli([command, 'missing'])).rejects.toThrow('Project missing not found');
    for (const name of ['.', '..']) {
      await expect(runCli([command, name])).rejects.toThrow(`Invalid name: ${name}`);
    }
    expect(api.requests).toHaveLength(1);
  });
});
