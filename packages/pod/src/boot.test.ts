import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import type {BootConfig} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {setUpWorkspace, type WorkspacePaths} from './boot.ts';

/** Text that a shell or tmux could run. */
const TRICKY = 'a "b" \'c\' `touch pwned` $(touch pwned) $HOME\n#{pane_id} & touch pwned ;';

let directory: string;
let paths: WorkspacePaths;
let origin: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-boot-'));
  const home = join(directory, 'home');
  mkdirSync(home);
  mkdirSync(join(directory, 'tmp'));
  paths = {
    repos: join(directory, 'repos'),
    home,
    tmp: join(directory, 'tmp'),
    instructions: join(directory, 'instructions.md'),
    bakedPi: join(directory, 'pi'),
  };
  // Not the Git config and hooks of the user who runs the tests
  vi.stubEnv('HOME', home);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');

  origin = join(directory, 'origin');
  mkdirSync(join(origin, 'tmp/catalog'), {recursive: true});
  writeFileSync(join(origin, 'tmp/catalog/movie'), 'movie');
  git(origin, 'init', '--quiet', '--initial-branch=trunk');
  commit('README', 'first');

  mkdirSync(join(directory, 'bin'));
  vi.stubEnv('PATH', `${join(directory, 'bin')}${delimiter}${process.env.PATH}`);
  fakeCommand('tmux');
  fakeCommand('chezmoi');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function git(path: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  return execFileSync('git', [...identity, ...args], {cwd: path, encoding: 'utf8'}).trim();
}

/** Commits a file to the origin. */
function commit(name: string, content: string): void {
  writeFileSync(join(origin, name), content);
  git(origin, 'add', '--all');
  git(origin, 'commit', '--quiet', `--message=${name}`);
}

/** Puts a command in the path that writes its arguments to a file, runs a script, and exits. */
function fakeCommand(name: string, exitCode = 0, script = ':'): void {
  const path = join(directory, 'bin', name);
  const log = `printf '%s\\0' "$@" > '${logPath(name)}'`;
  writeFileSync(path, `#!/bin/sh\n${log}\n${script}\nexit ${exitCode}\n`);
  chmodSync(path, 0o755);
}

function logPath(name: string): string {
  return join(directory, `${name}.log`);
}

/** Returns the arguments of the last call of a fake command. */
function argumentsOf(name: string): string[] {
  return readFileSync(logPath(name), 'utf8').split('\0').slice(0, -1);
}

async function setUp(fields: Partial<BootConfig> = {}, chezmoiRepo?: string): Promise<void> {
  const config: BootConfig = {
    repos: [],
    setupCommand: null,
    devCommand: null,
    instructions: null,
    prompt: null,
    ...fields,
  };
  await setUpWorkspace(config, {paths, chezmoiRepo});
}

function repo(branch = 'sofa/fix'): BootConfig['repos'][number] {
  const url = `file://${origin}`;
  return {name: 'app', url, defaultBranch: 'trunk', branch, access: 'branches'};
}

describe('repos', () => {
  it('checks out the branch, from the default one', async () => {
    await setUp({repos: [repo(), {...repo('trunk'), name: 'docs'}]});

    const app = join(paths.repos, 'app');
    expect(git(app, 'branch', '--show-current')).toBe('sofa/fix');
    expect(git(app, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'HEAD'));
    expect(git(app, 'remote', 'get-url', 'origin')).toBe(`file://${origin}`);
    expect(git(app, 'status', '--porcelain')).toBe('');
    expect(git(join(paths.repos, 'docs'), 'branch', '--show-current')).toBe('trunk');
  });

  it('keeps the folders that are mounted in services', async () => {
    const catalog = join(paths.repos, 'app/tmp/catalog');
    const empty = join(paths.repos, 'app/data/empty');
    mkdirSync(catalog, {recursive: true});
    mkdirSync(empty, {recursive: true});
    // Written by a service before the checkout
    writeFileSync(join(catalog, 'movie'), 'other');
    writeFileSync(join(catalog, 'cache'), 'cache');
    const inodes = [catalog, empty].map(path => statSync(path).ino);

    await setUp({repos: [repo()]});

    expect([catalog, empty].map(path => statSync(path).ino)).toEqual(inodes);
    expect(readFileSync(join(catalog, 'movie'), 'utf8')).toBe('movie');
    expect(readFileSync(join(catalog, 'cache'), 'utf8')).toBe('cache');
  });

  it('keeps commits and changes when the pod starts again', async () => {
    await setUp({repos: [repo()]});
    const app = join(paths.repos, 'app');
    writeFileSync(join(app, 'committed'), 'mine');
    git(app, 'add', 'committed');
    git(app, 'commit', '--quiet', '--message=mine');
    const head = git(app, 'rev-parse', 'HEAD');
    writeFileSync(join(app, 'README'), 'changed');
    writeFileSync(join(app, 'untracked'), 'new');
    commit('README', 'second');

    await setUp({repos: [repo()]});

    expect(git(app, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(app, 'README'), 'utf8')).toBe('changed');
    expect(readFileSync(join(app, 'untracked'), 'utf8')).toBe('new');
    expect(git(app, 'rev-parse', 'origin/trunk')).toBe(git(origin, 'rev-parse', 'HEAD'));
  });

  it('keeps the history that new commits share with the workspace when the pod starts again', async () => {
    await setUp({repos: [repo()]});
    const app = join(paths.repos, 'app');
    const start = git(app, 'rev-parse', 'HEAD');
    commit('README', 'second');
    commit('README', 'third');

    await setUp({repos: [repo()]});

    expect(git(app, 'merge-base', 'HEAD', 'origin/trunk')).toBe(start);
    expect(git(app, 'rev-list', '--count', 'HEAD..origin/trunk')).toBe('2');
  });

  it('starts again without the network', async () => {
    await setUp({repos: [repo()]});
    rmSync(origin, {recursive: true});

    await setUp({repos: [repo()]});

    expect(readFileSync(join(paths.repos, 'app/README'), 'utf8')).toBe('first');
  });

  it('finishes a checkout that stopped halfway', async () => {
    const app = join(paths.repos, 'app');
    mkdirSync(app, {recursive: true});
    git(app, 'init', '--quiet');
    git(app, 'remote', 'add', 'origin', 'file:///missing');
    writeFileSync(join(app, 'README'), 'partial');

    await setUp({repos: [repo()]});

    expect(readFileSync(join(app, 'README'), 'utf8')).toBe('first');
    expect(git(app, 'status', '--porcelain')).toBe('');
  });

  it('fails when a repo cannot be fetched', async () => {
    await expect(setUp({repos: [{...repo(), url: 'file:///missing'}]})).rejects.toThrow();
    expect(existsSync(logPath('tmux'))).toBe(false);
  });

  it('does not take a URL for an option', async () => {
    await expect(
      setUp({repos: [{...repo(), url: `--upload-pack=touch ${directory}/pwned`}]}),
    ).rejects.toThrow();
    expect(existsSync(join(directory, 'pwned'))).toBe(false);
  });
});

describe('the default branch', () => {
  const app = () => join(paths.repos, 'app');
  const hook = () => join(app(), '.git/hooks/pre-push');

  /** Sets up a workspace with a new commit. */
  async function setUpWithCommit(fields: Partial<BootConfig['repos'][number]> = {}): Promise<void> {
    await setUp({repos: [{...repo(), ...fields}]});
    git(app(), 'commit', '--quiet', '--allow-empty', '--message=mine');
  }

  /** Pushes from the workspace, and returns what Git prints when it fails. */
  function push(...args: string[]): string {
    try {
      execFileSync('git', ['push', '--quiet', 'origin', ...args], {cwd: app(), stdio: 'pipe'});
      return '';
    } catch (error) {
      return String(error);
    }
  }

  it.each(['HEAD:trunk', '+HEAD:refs/heads/trunk', ':trunk'])(
    'refuses to push %s',
    async refspec => {
      await setUpWithCommit();

      expect(push('HEAD:sofa/ok', refspec)).toContain(
        'push another branch than refs/heads/trunk, and open a pull request',
      );
      expect(git(origin, 'branch', '--format=%(refname:short)')).toBe('trunk');
    },
  );

  it('allows other branches', async () => {
    await setUpWithCommit();

    expect(push('HEAD:sofa/fix', 'HEAD:trunk-2', 'HEAD:refs/tags/v1')).toBe('');
    expect(push(':trunk-2')).toBe('');
    expect(git(origin, 'branch', '--format=%(refname:short)')).toBe('sofa/fix\ntrunk');
  });

  it.each(["it's-$(touch\tpwned)", '`touch<pwned`', "';exit#", '$HOME"&%s'])(
    'can have the name %j',
    async name => {
      const defaultBranch = name.replaceAll('\t', '$IFS');
      git(origin, 'branch', '--', defaultBranch);
      await setUpWithCommit({defaultBranch});

      expect(push(`HEAD:refs/heads/${defaultBranch}`)).toContain('Sofa: push another branch');
      expect(push('HEAD:sofa/fix')).toBe('');
      expect(existsSync(join(app(), 'pwned'))).toBe(false);
    },
  );

  it('is protected after it changed', async () => {
    await setUpWithCommit();
    git(origin, 'checkout', '--quiet', '-b', 'next');
    await setUp({repos: [{...repo(), defaultBranch: 'next'}]});

    expect(push('HEAD:next')).toContain('push another branch than refs/heads/next');
    expect(push('HEAD:trunk')).toBe('');
  });

  it('is protected again after a restart, but never in place of another hook', async () => {
    await setUp({repos: [repo()]});
    rmSync(hook());
    await setUp({repos: [repo()]});
    expect(statSync(hook()).mode & 0o111).toBe(0o111);

    writeFileSync(hook(), 'mine');
    await setUp({repos: [repo()]});
    expect(readFileSync(hook(), 'utf8')).toBe('mine');
  });

  it.each(['direct', 'read'] as const)('is not protected with the access %s', async access => {
    await setUp({repos: [{...repo(), access}]});

    expect(existsSync(hook())).toBe(false);
  });

  it('does not keep the workspace from starting when it cannot be protected', async () => {
    await setUp({repos: [repo()]});
    rmSync(join(app(), '.git/hooks'), {recursive: true});
    writeFileSync(join(app(), '.git/hooks'), '');

    await setUp({repos: [repo()]});

    expect(argumentsOf('tmux')).toContain('new-session');
  });
});

describe('tmux', () => {
  /** Returns the words after the script that bash runs in a window. */
  function scriptArguments(window: 'pi' | 'dev'): string[] {
    const words = argumentsOf('tmux');
    const start = words.lastIndexOf(window);
    const end = words.indexOf(';', start);
    return words.slice(start + 1, end === -1 ? undefined : end);
  }

  it('starts Pi in the first repo, and keeps the windows of commands that end', async () => {
    await setUp({repos: [repo(), {...repo(), name: 'docs'}]});

    const app = join(paths.repos, 'app');
    expect(argumentsOf('tmux')).toEqual([
      'start-server',
      ';',
      ...['set-option', '-g', 'remain-on-exit', 'on'],
      ';',
      ...['new-session', '-d', '-s', 'main', '-n', 'pi', '-c', app],
      ...['bash', '-lc', expect.stringContaining('exec pi'), 'pi', ''],
    ]);
  });

  it('starts at home without repos', async () => {
    await setUp();

    const words = argumentsOf('tmux');
    expect(words[words.indexOf('-c') + 1]).toBe(paths.home);
  });

  it('passes the commands to a second window in files', async () => {
    await setUp({setupCommand: `echo ${TRICKY}`, devCommand: 'pnpm dev'});

    const [setupPath = '', devPath = ''] = scriptArguments('dev');
    expect(readFileSync(setupPath, 'utf8')).toBe(`echo ${TRICKY}`);
    expect(readFileSync(devPath, 'utf8')).toBe('pnpm dev');
  });

  it('keeps long texts out of the command, which tmux limits to 16 KiB', async () => {
    const text = 'a'.repeat(20_000);
    await setUp({setupCommand: text, devCommand: text, prompt: text});

    expect(argumentsOf('tmux').join(' ').length).toBeLessThan(2_000);
  });

  it.each([
    [{setupCommand: 'make'}, ['sofa-setup.sh', '']],
    [{devCommand: 'make'}, ['', 'sofa-dev.sh']],
  ])('opens the window for %j', async (fields, files) => {
    await setUp(fields);

    expect(scriptArguments('dev')).toEqual(files.map(file => file && join(paths.tmp, file)));
  });

  it('gives Pi the prompt in a file, but not again after a restart', async () => {
    await setUp({prompt: TRICKY});
    expect(scriptArguments('pi')).toEqual([join(paths.tmp, 'sofa-prompt.md')]);
    expect(readFileSync(join(paths.tmp, 'sofa-prompt.md'), 'utf8')).toBe(TRICKY);

    await setUp({prompt: TRICKY});
    expect(scriptArguments('pi')).toEqual(['']);
  });

  it('gives Pi the prompt again if tmux did not start', async () => {
    fakeCommand('tmux', /* exitCode= */ 1);
    await expect(setUp({prompt: 'Fix it'})).rejects.toThrow();

    fakeCommand('tmux');
    await setUp({prompt: 'Fix it'});
    expect(scriptArguments('pi')).toEqual([join(paths.tmp, 'sofa-prompt.md')]);
  });

  it('keeps Pi from reading a prompt as the name of a file', async () => {
    await setUp({prompt: '@someone asked for this'});

    expect(readFileSync(join(paths.tmp, 'sofa-prompt.md'), 'utf8')).toBe(
      ' @someone asked for this',
    );
  });
});

describe('the scripts', () => {
  // Runs the script of a window like tmux does, with a fake Pi
  function run(window: 'pi' | 'dev'): {output: string; status: number} {
    const words = argumentsOf('tmux').map(word => word.replace(/\\;$/, ';'));
    const start = words.lastIndexOf(window);
    const command = words.slice(start - 3, start + 3).filter(word => word !== undefined);
    const [bash = '', ...args] = command.slice(0, window === 'pi' ? 5 : 6);
    // Without -l, which would read the profile of the user who runs the tests
    args[0] = '-c';
    try {
      const output = execFileSync(bash, args, {cwd: directory, encoding: 'utf8', stdio: 'pipe'});
      return {output, status: 0};
    } catch (error) {
      if (error instanceof Error && 'status' in error && typeof error.status === 'number') {
        return {output: '', status: error.status};
      }
      throw error;
    }
  }

  it('starts Pi with exactly the prompt', async () => {
    fakeCommand('pi');
    await setUp({prompt: TRICKY});
    run('pi');
    expect(argumentsOf('pi')).toEqual(['--', TRICKY]);

    await setUp({prompt: TRICKY});
    run('pi');
    expect(argumentsOf('pi')).toEqual(['--continue']);
    expect(existsSync(join(directory, 'pwned'))).toBe(false);
  });

  it('runs the setup command, then the dev command', async () => {
    await setUp({setupCommand: 'echo "a;b"', devCommand: 'echo dev;'});

    expect(run('dev')).toEqual({output: 'a;b\ndev\n', status: 0});
  });

  it('does not run the dev command when the setup fails', async () => {
    await setUp({setupCommand: 'exit 3', devCommand: 'echo dev'});

    expect(run('dev')).toEqual({output: '', status: 3});
  });
});

describe('Pi', () => {
  it('gets the packages of the image, whatever the dotfiles say', async () => {
    const agent = join(paths.home, '.pi/agent');
    const packages = ['npm:pi-tidy@1.0.0', '/opt/pi/pi-extensions/packages/pi-usage'];
    mkdirSync(paths.bakedPi);
    writeFileSync(join(paths.bakedPi, 'packages.json'), JSON.stringify({packages}));
    mkdirSync(agent, {recursive: true});
    fakeCommand('chezmoi', 0, `echo '{"packages": ["npm:other"]}' > '${agent}/settings.json'`);

    await setUp({}, 'https://github.com/nat-e/dotfiles.git');

    expect(JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8'))).toEqual({packages});
    expect(readlinkSync(join(agent, 'extensions/sofa-bridge.js'))).toBe(
      '/opt/sofa/pi-bridge/index.js',
    );
  });

  it('gets the instructions of the project, outside of its repos', async () => {
    await setUp({repos: [repo()], instructions: TRICKY});

    expect(readFileSync(paths.instructions, 'utf8')).toBe(TRICKY);
    expect(git(join(paths.repos, 'app'), 'status', '--porcelain')).toBe('');
  });

  it('gets no instructions when there are none', async () => {
    await setUp();

    expect(existsSync(paths.instructions)).toBe(false);
  });
});

describe('dotfiles', () => {
  it('are optional', async () => {
    await setUp();
    expect(existsSync(logPath('chezmoi'))).toBe(false);

    fakeCommand('chezmoi', /* exitCode= */ 1);
    await setUp({}, 'https://github.com/nat-e/dotfiles.git');
    expect(argumentsOf('chezmoi')).toContain('https://github.com/nat-e/dotfiles.git');
    expect(argumentsOf('tmux')).toContain('new-session');
  });
});
