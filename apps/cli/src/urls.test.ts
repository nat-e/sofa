import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import type {WorkspaceUrlsResponse} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi, WORKSPACE} from '../test/fake-api.ts';
import {fakeCommand} from '../test/fake-command.ts';
import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';
import {cacheDir} from './config.ts';
import {spawnSelf} from './self-spawn.ts';
import type {Terminal} from './terminal.ts';

const TERMINAL: Terminal = {
  isInteractive: true,
  readInput: () => Promise.reject(new Error('Nothing to read')),
  confirm: () => Promise.reject(new Error('Nothing to confirm')),
  notify: () => undefined,
  promptContinue: () => Promise.reject(new Error('Nothing to wait for')),
};

const URLS: WorkspaceUrlsResponse = {
  workspaceId: WORKSPACE.id,
  name: 'taxes',
  state: 'running',
  previews: [
    {name: 'admin-api', port: 8080, url: 'https://admin-api-0123.preview.example'},
    {name: 'web', port: 5173, url: 'https://web-0123.preview.example'},
  ],
};

let directory: string;
let api: FakeApi;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-urls-'));
  api = await startFakeApi();
  api.answer = request =>
    request === 'GET /v1/workspaces' ? [200, {workspaces: [WORKSPACE]}] : [200, URLS];
  vi.stubEnv('PATH', `${directory}${delimiter}/usr/bin${delimiter}/bin`);
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  // The URLs are secrets, so nothing may keep them
  expect(existsSync(cacheDir())).toBe(false);
  expect(spawnSelf).not.toHaveBeenCalled();
  api.close();
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function urls(...args: string[]): Promise<string> {
  return runCli(['urls', ...args], TERMINAL);
}

describe('sofa urls', () => {
  it('prints the URL of each preview', async () => {
    expect(await urls('taxes')).toMatchInlineSnapshot(`
      "NAME       PORT  URL
      admin-api  8080  https://admin-api-0123.preview.example
      web        5173  https://web-0123.preview.example"
    `);
    expect(api.requests).toEqual(['GET /v1/workspaces/taxes/urls']);
  });

  it('prints JSON with --json', async () => {
    expect(JSON.parse(await urls('taxes', '--json'))).toEqual(URLS);
  });

  it('says when there are no previews', async () => {
    api.answer = () => [200, {...URLS, previews: []}];

    expect(await urls('taxes')).toBe('Workspace taxes has no previews.');
    expect(JSON.parse(await urls('taxes', '--json'))).toMatchObject({previews: []});
  });

  it('prints why the API refuses', async () => {
    api.answer = () => refusal(503, 'Sofa has no preview domain');

    await expect(urls('taxes')).rejects.toThrow('Sofa has no preview domain');
  });

  it('only asks for the URLs of a workspace', async () => {
    await expect(urls('..')).rejects.toThrow('Invalid name: ..');
    expect(api.requests).toEqual([]);

    await urls('a/../b?c');
    expect(api.requests).toEqual(['GET /v1/workspaces/a%2F..%2Fb%3Fc/urls']);
  });
});

describe('sofa urls without a name', () => {
  it('lets the user pick a workspace with fzf', async () => {
    const input = join(directory, 'input');
    fakeCommand(directory, 'fzf', `tee '${input}' | sed -n 2p`);

    expect(JSON.parse(await urls('--json'))).toEqual(URLS);

    expect(readFileSync(input, 'utf8')).toContain('taxes');
    expect(api.requests).toEqual(['GET /v1/workspaces', 'GET /v1/workspaces/taxes/urls']);
  });

  it.each([1, 130])('prints nothing when fzf is left with %i', async code => {
    fakeCommand(directory, 'fzf', `exit ${code}`);

    expect(await urls()).toBe('');
    expect(api.requests).toEqual(['GET /v1/workspaces']);
  });

  it('asks for a name without fzf', async () => {
    vi.stubEnv('PATH', directory);
    const run = urls();

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow('Workspace name required. Install fzf');
  });

  it('asks for a name without a terminal', async () => {
    const run = runCli(['urls'], {...TERMINAL, isInteractive: false});

    await expect(run).rejects.toThrow('Workspace name required.');
  });
});
