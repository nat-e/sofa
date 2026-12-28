import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fakeCommand, stubPath} from '../test/fake-command.ts';
import {installDevTools, writeUserSettings} from './user-settings.ts';

/** Text that a shell, Git or tmux could run or expand. */
const TRICKY = '-a "b" \'c\' `touch pwned` $(touch pwned) $(SOFA_WORKSPACE_TOKEN) \\ ; # [d]';

let home: string;
let folder: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sofa-user-'));
  folder = join(home, '.config/sofa');
  vi.spyOn(console, 'error').mockReturnValue();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, {recursive: true});
});

function read(path: string): string {
  return readFileSync(join(home, path), 'utf8');
}

function gitConfig(key: string): string {
  const args = ['config', '--file', join(folder, 'gitconfig'), '--null', '--get', key];
  return execFileSync('git', args, {encoding: 'utf8'}).slice(0, -1);
}

describe('writeUserSettings', () => {
  it('writes the texts exactly, and runs nothing of them', async () => {
    const text = `\n${TRICKY}\n\ttouch pwned\r\n\n`;

    await writeUserSettings({shell: text, tmux: text, git: {name: TRICKY, email: TRICKY}}, home);

    expect(read('.config/sofa/zshrc')).toBe(text);
    expect(read('.config/sofa/tmux.conf')).toBe(text);
    expect([gitConfig('user.name'), gitConfig('user.email')]).toEqual([TRICKY, TRICKY]);
    expect(readdirSync(home).toSorted()).toEqual(['.config', '.zshrc']);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('deletes what has no setting anymore, dev tools included', async () => {
    await writeUserSettings({shell: 'a', tmux: 'b', git: {name: 'c'}}, home);
    const devTools = join(home, '.config/mise/conf.d/10-sofa.toml');
    mkdirSync(join(devTools, '..'), {recursive: true});
    writeFileSync(devTools, '');

    await writeUserSettings({git: {email: 'd@example.com'}}, home);

    expect(readdirSync(folder)).toEqual(['gitconfig']);
    expect(() => gitConfig('user.name')).toThrow();
    expect(gitConfig('user.email')).toBe('d@example.com');
    expect(existsSync(devTools)).toBe(false);
  });

  it('creates the .zshrc that keeps zsh from asking, but never changes one', async () => {
    await writeUserSettings({}, home);
    expect(read('.zshrc')).toBe('');

    writeFileSync(join(home, '.zshrc'), 'mine');
    await writeUserSettings({}, home);
    expect(read('.zshrc')).toBe('mine');
  });

  it('only logs an error', async () => {
    writeFileSync(join(home, '.config'), 'not a folder');

    await writeUserSettings({shell: 'a'}, home);

    expect(console.error).toHaveBeenCalledOnce();
  });
});

describe('installDevTools', () => {
  let miseCalls: () => string[][];

  /** Makes `mise` run a shell script. */
  function fakeMise(script: string): void {
    const bin = join(home, 'bin');
    mkdirSync(bin, {recursive: true});
    stubPath(bin);
    miseCalls = fakeCommand(bin, 'mise', script);
  }

  const log = () => read('.local/state/sofa/dev-tools.log');

  it('adds each tool to the config of mise, from the home and without a question', async () => {
    fakeMise('echo "$MISE_YES $(pwd -P)"');

    await installDevTools(['fzf@0.77.0', TRICKY], {home});

    const config = join(home, '.config/mise/conf.d/10-sofa.toml');
    expect(miseCalls()).toEqual([
      ['use', '--path', config, '--', 'fzf@0.77.0'],
      ['use', '--path', config, '--', TRICKY],
    ]);
    expect(log()).toMatch(/^1 .*sofa-user-/m);
  });

  it('goes on after a tool that fails, and says why in the log', async () => {
    fakeMise('[ "$5" != unknown ] || { echo "no such tool" >&2; exit 1; }');

    await installDevTools(['unknown', 'fzf'], {home});

    expect(miseCalls()).toHaveLength(2);
    expect(log()).toMatch(/^--- unknown\nno such tool\nNot installed: .*exit code 1.*\n--- fzf\n$/);
  });

  it('says in the log that mise is missing', async () => {
    vi.stubEnv('PATH', '/nowhere');

    await installDevTools(['fzf'], {home});

    expect(log()).toContain('ENOENT');
  });

  it.each([[['slow', 'fzf']], [['slow']]])(
    'waits for mise to end once it is stopped, and starts no other: %j',
    async tools => {
      const stopping = new AbortController();
      fakeMise(
        `trap 'sleep 0.3; touch ended; exit' INT; touch started; while :; do sleep 0.05; done`,
      );
      const installed = installDevTools(tools, {home, signal: stopping.signal});
      await expect.poll(() => existsSync(join(home, 'started')), {timeout: 10_000}).toBe(true);

      stopping.abort();
      await installed;

      expect(existsSync(join(home, 'ended'))).toBe(true);
      expect(miseCalls()).toHaveLength(1);
      expect(log()).toContain('Stopped before all tools were installed');
    },
  );

  it('only logs an error', async () => {
    writeFileSync(join(home, '.local'), 'not a folder');

    await installDevTools(['fzf'], {home});

    expect(console.error).toHaveBeenCalledOnce();
  });
});
