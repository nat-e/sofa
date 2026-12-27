import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {MAX_COMMAND_ERROR_LENGTH, PodCommandResultSchema, type TabReloads} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {fakeCommand} from '../test/fake-command.ts';
import {syncWorkspace} from './sync.ts';

const TABS: TabReloads = {reloaded: 1, deferred: 2, timedOut: 0};

let directory: string;
let bin: string;
let config: string;
let tmuxCalls: () => string[][];
const reloadTabs = vi.fn<() => Promise<TabReloads>>();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-sync-'));
  bin = join(directory, 'bin');
  mkdirSync(bin);
  vi.stubEnv('PATH', `${bin}${delimiter}/usr/bin${delimiter}/bin`);
  vi.spyOn(console, 'error').mockReturnValue();
  tmuxCalls = fakeCommand(bin, 'tmux');
  config = join(directory, '.tmux.conf');
  writeFileSync(config, '');
  reloadTabs.mockReset().mockResolvedValue(TABS);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, {recursive: true});
});

async function sync(chezmoiRepo?: string) {
  const result = await syncWorkspace({home: directory, chezmoiRepo, reloadTabs});
  expect(PodCommandResultSchema.parse(result)).toEqual(result);
  return result;
}

it('applies the dotfiles, then makes tmux and Pi load them', async () => {
  const order: string[] = [];
  // The real one always leaves a repo
  const chezmoiCalls = fakeCommand(bin, 'chezmoi', 'git init --quiet "$HOME/.local/share/chezmoi"');
  reloadTabs.mockImplementation(async () => {
    order.push(`chezmoi: ${chezmoiCalls().length}, tmux: ${tmuxCalls().length}`);
    return TABS;
  });

  expect(await sync('https://github.com/nat-e/dotfiles.git')).toEqual({
    ok: true,
    chezmoi: 'applied',
    tmux: 'reloaded',
    tmuxError: null,
    piTabs: TABS,
  });

  expect(tmuxCalls()).toEqual([['list-sessions'], ['source-file', '--', config]]);
  expect(order).toEqual(['chezmoi: 1, tmux: 2']);
});

it("keeps the project's tools of Pi", async () => {
  fakeCommand(bin, 'chezmoi', 'rm -rf "$HOME/.pi"; git init --quiet "$HOME/.local/share/chezmoi"');
  const mcpUrl = 'http://127.0.0.1:4000/mcp';
  const chezmoiRepo = 'https://github.com/nat-e/dotfiles.git';

  await syncWorkspace({home: directory, chezmoiRepo, mcpUrl, reloadTabs});

  expect(readFileSync(join(directory, '.pi/agent/mcp.json'), 'utf8')).toContain(mcpUrl);
});

it('loads the config again without a dotfiles repo', async () => {
  expect(await sync()).toMatchObject({chezmoi: 'skipped', tmux: 'reloaded', piTabs: TABS});
});

it('skips tmux without a config', async () => {
  rmSync(config);

  expect(await sync()).toMatchObject({tmux: 'skipped', tmuxError: null});
  expect(tmuxCalls()).toEqual([]);
});

it('skips a tmux that does not run', async () => {
  tmuxCalls = fakeCommand(bin, 'tmux', 'exit 1');

  expect(await sync()).toMatchObject({tmux: 'skipped', tmuxError: null});
  expect(tmuxCalls()).toEqual([['list-sessions']]);
});

it('says why tmux refuses its config, and still reloads Pi', async () => {
  const script = `[ "$1" = list-sessions ] || { printf 'line 1:\\n\\033[31munknown%0600d' 1 >&2; exit 1; }`;
  fakeCommand(bin, 'tmux', script);

  const result = await sync();

  expect(result).toMatchObject({ok: true, tmux: 'error', piTabs: TABS});
  const text = 'tmuxError' in result ? result.tmuxError : null;
  expect(text).toContain('line 1: [31munknown0');
  expect(text).toHaveLength(MAX_COMMAND_ERROR_LENGTH);
});

it('says why the dotfiles cannot be applied, and reloads nothing', async () => {
  fakeCommand(bin, 'chezmoi', `printf 'no access%0600d' 1 >&2; exit 1`);

  const result = await sync('https://github.com/nat-e/dotfiles.git');

  expect(result).toEqual({ok: false, error: expect.stringContaining('no access0')});
  expect(result.ok ? '' : result.error).toHaveLength(MAX_COMMAND_ERROR_LENGTH);
  expect(tmuxCalls()).toEqual([]);
  expect(reloadTabs).not.toHaveBeenCalled();
});
