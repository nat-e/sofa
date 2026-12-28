import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  parseSettingsYaml,
  renderSettingsTemplate,
  type User,
  type UserSettings,
} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type FakeApi, refusal, startFakeApi} from '../test/fake-api.ts';
import {TERMINAL} from '../test/fixtures.ts';
import {runCli} from './cli.ts';

const USER: User = {login: 'ada@example.com', name: 'Ada Lovelace'};
const SETTINGS: UserSettings = {
  devTools: ['neovim'],
  shell: '\n\n  alias a="b \'c\'"  # $(d) `e`\n\t\\\n\n\n',
  tmux: 'bind -n M-g new-window "zsh -ic lazygit"',
};
const UPDATED = 'Updated your settings. Workspaces get them when they next start';

let directory: string;
let api: FakeApi;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-settings-'));
  api = await startFakeApi();
  api.answer = () => [200, {user: USER, settings: SETTINGS}];
  vi.stubEnv('SOFA_API_URL', api.url);
});

afterEach(() => {
  vi.unstubAllEnvs();
  api.close();
  rmSync(directory, {recursive: true});
});

/** Sets $VISUAL to an editor that keeps what it opens, then runs a shell script on the file `$1`. */
function useEditor(script: string): void {
  const path = join(directory, 'editor');
  writeFileSync(path, `#!/bin/sh\ncp "$1" '${directory}/opened'\n${script}\n`);
  chmodSync(path, 0o755);
  vi.stubEnv('VISUAL', path);
}

function opened(): string {
  return readFileSync(join(directory, 'opened'), 'utf8');
}

function writeYaml(yaml: string): string {
  const path = join(directory, 'settings.yaml');
  writeFileSync(path, yaml);
  return path;
}

describe('sofa settings', () => {
  it('prints YAML that edit accepts, with the same settings', async () => {
    const yaml = await runCli(['settings']);
    expect(parseSettingsYaml(yaml)).toEqual({ok: true, settings: SETTINGS});

    const terminal = {...TERMINAL, isInteractive: false, readInput: () => Promise.resolve(yaml)};
    expect(await runCli(['settings', 'edit', '--file', '-'], terminal)).toBe(UPDATED);
    expect(api.requests).toEqual(['GET /v1/settings', 'PUT /v1/settings']);
    expect(api.bodies).toEqual([SETTINGS]);
  });

  it('prints who the user is with --json', async () => {
    expect(JSON.parse(await runCli(['settings', '--json']))).toEqual({
      user: USER,
      settings: SETTINGS,
    });
  });

  it('prints why there are none', async () => {
    api.answer = () => refusal(403, 'Tailscale did not say who you are');

    await expect(runCli(['settings'])).rejects.toThrow('Tailscale did not say who you are');
  });
});

describe('sofa settings edit', () => {
  it('changes only what the user changes', async () => {
    useEditor(`sed 's/neovim/helix/' '${directory}/opened' >"$1"`);

    expect(await runCli(['settings', 'edit'], TERMINAL)).toBe(UPDATED);

    expect(api.bodies).toEqual([{...SETTINGS, devTools: ['helix']}]);
  });

  it('starts from the template without settings, and saves nothing without a change', async () => {
    api.answer = () => [200, {user: USER, settings: {}}];
    useEditor('');

    expect(await runCli(['settings', 'edit'], TERMINAL)).toBe('No changes made.');

    expect(opened()).toBe(renderSettingsTemplate());
    expect(api.requests).toEqual(['GET /v1/settings']);
  });

  it('clears the settings when the file is empty', async () => {
    useEditor(': >"$1"');

    expect(await runCli(['settings', 'edit'], TERMINAL)).toBe(UPDATED);

    expect(api.bodies).toEqual([{}]);
  });

  it('opens the editor again with what is wrong', async () => {
    useEditor(`if grep -q '^# ! ' "$1"; then echo 'tmux: a' >"$1"; else echo 'tmx: a' >"$1"; fi`);
    const confirm = vi.fn(() => Promise.resolve(true));

    expect(await runCli(['settings', 'edit'], {...TERMINAL, confirm})).toBe(UPDATED);

    expect(opened()).toBe('# ! Invalid settings:\n# !   tmx: Unknown field\ntmx: a\n');
    expect(confirm).toHaveBeenCalledOnce();
    expect(api.bodies).toEqual([{tmux: 'a'}]);
  });

  it.each([
    ['devTools: [--postinstall]', 'devTools.0'],
    ['agents: {pi: {settings: {packages: []}}}', 'agents.pi.settings.packages'],
    ['shell: "\\0"', 'shell: Must not contain NUL'],
    [`shell: ${'a'.repeat(61_440)}`, 'Must be at most 60 KiB'],
  ])('refuses %.50s before it asks the API', async (yaml, message) => {
    await expect(runCli(['settings', 'edit', '--file', writeYaml(yaml)])).rejects.toThrow(message);
    expect(api.requests).toEqual([]);
  });

  it('suggests --file without a terminal', async () => {
    const terminal = {...TERMINAL, isInteractive: false};

    await expect(runCli(['settings', 'edit'], terminal)).rejects.toThrow('--file <path>');
  });
});

it.each([
  [['settings', 'show'], /^Unknown command: settings show/],
  [['settings', 'edit', 'a'], /^Too many arguments: a/],
  [['settings', 'edit', '--json'], /--json/],
  [['settings', '--file', 'a'], /--file/],
])('rejects the arguments %j', async (args, message) => {
  await expect(runCli(args, TERMINAL)).rejects.toThrow(message);
  expect(api.requests).toEqual([]);
});
