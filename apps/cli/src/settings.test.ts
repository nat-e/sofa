import type {Project, Settings} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {STATUS} from '../test/fixtures.ts';
import {statusCache} from './cache.ts';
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
let settings: Settings;

beforeEach(async () => {
  settings = {paused: false, maxLargeWorkspaces: 4};
  api = await startFakeApi();
  api.answer = request => {
    if (request === 'GET /v1/status') {
      return [200, STATUS];
    }
    if (request.endsWith(' /v1/settings')) {
      return [200, settings];
    }
    return request.startsWith('POST /v1/projects/life/')
      ? [200, LIFE]
      : refusal(404, 'Project missing not found');
  };
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  vi.unstubAllEnvs();
  api.close();
});

describe.each([
  ['pause', 'Paused', true],
  ['resume', 'Resumed', false],
])('sofa %s', (command, verb, paused) => {
  it('changes all of Sofa without a project, and the cached status', async () => {
    await statusCache.fetch(api.url);
    const before = await statusCache.read(api.url);
    settings = {paused, maxLargeWorkspaces: 7};

    expect(await runCli([command])).toBe(`${verb} Sofa`);
    expect(JSON.parse(await runCli([command, '--json']))).toEqual(settings);

    expect(api.requests.slice(1)).toEqual(['PATCH /v1/settings', 'PATCH /v1/settings']);
    expect(api.bodies).toEqual([{paused}, {paused}]);
    expect(await statusCache.read(api.url)).toEqual({
      ...before,
      status: {...STATUS, ...settings},
    });
  });

  it('changes only the project that it gets', async () => {
    expect(await runCli([command, 'life'])).toBe(`${verb} project life`);
    expect(JSON.parse(await runCli([command, 'life', '--json']))).toEqual(LIFE);

    const request = `POST /v1/projects/life/${command}`;
    expect(api.requests).toEqual([request, request]);
  });

  it('says that a project is missing, and refuses names that change the path', async () => {
    await expect(runCli([command, 'missing'])).rejects.toThrow('Project missing not found');
    for (const name of ['.', '..']) {
      await expect(runCli([command, name])).rejects.toThrow(`Invalid name: ${name}`);
    }
    expect(api.requests).toHaveLength(1);
  });
});

describe('sofa settings', () => {
  it('prints the settings like the status, and updates the cached one', async () => {
    await statusCache.fetch(api.url);
    settings = {paused: true, maxLargeWorkspaces: 2};

    const output = await runCli(['settings']);

    expect(output).toBe('Paused:                yes\nMax large workspaces:  2');
    expect(await runCli(['status'])).toContain(output);
    expect(JSON.parse(await runCli(['settings', '--json']))).toEqual(settings);
    expect(api.requests.slice(1)).toEqual(['GET /v1/settings', 'GET /v1/settings']);
  });

  it('changes the limit of large workspaces', async () => {
    await statusCache.fetch(api.url);
    settings = {paused: false, maxLargeWorkspaces: 6};

    expect(await runCli(['settings', '--max-large', '6'])).toBe(
      'Paused:                no\nMax large workspaces:  6',
    );

    expect(api.requests.at(-1)).toBe('PATCH /v1/settings');
    expect(api.bodies).toEqual([{maxLargeWorkspaces: 6}]);
    expect((await statusCache.read(api.url))?.status.maxLargeWorkspaces).toBe(6);
  });

  it('leaves no status in an empty cache', async () => {
    await runCli(['settings']);

    expect(await statusCache.read(api.url)).toBeUndefined();
  });
});
