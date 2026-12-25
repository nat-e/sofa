import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {BootConfig} from '@sofa/contract';
import {INSTRUCTIONS_PATH} from './pi-bridge.ts';
import {INITIAL_PROMPT_VARIABLE, PRIMARY_TAB_VARIABLE} from './protocol.ts';

const DOTFILES_TIMEOUT_MS = 120_000;

type BootRepo = BootConfig['repos'][number];

/** The script that starts Pi with the prompt in the file `$1`, or else in its last session. */
const PI_SCRIPT = 'if [ -n "$1" ]; then exec pi -- "$(cat -- "$1")"; else exec pi --continue; fi';

/** The script that runs the file `$1`, then the file `$2` if that succeeds. Both can be empty. */
const DEV_SCRIPT =
  'if [ -n "$1" ]; then bash "$1" || exit; fi; if [ -n "$2" ]; then exec bash "$2"; fi';

/** The `pre-push` hook that refuses to push to the ref in Git's setting `sofa.protectedRef`. */
const PRE_PUSH_SCRIPT = `#!/bin/sh
# Installed by Sofa. Refuses to push to the default branch
protected=$(git config --get sofa.protectedRef) || exit 0
while IFS=' ' read -r _ _ remote_ref _; do
  if [ "$remote_ref" = "$protected" ]; then
    printf 'Sofa: push another branch than %s, and open a pull request\\n' "$remote_ref" >&2
    exit 1
  fi
done
`;

/** The paths of the parts of a workspace. */
export interface WorkspacePaths {
  repos: string;
  home: string;
  /** The folder for the files that only this start needs. */
  tmp: string;
  instructions: string;
  /** The bundled Pi extension. */
  piBridge: string;
}

/** The paths in a pod. */
const POD_PATHS: WorkspacePaths = {
  repos: '/workspace/repos',
  home: '/workspace/home',
  tmp: '/tmp',
  instructions: INSTRUCTIONS_PATH,
  piBridge: '/opt/sofa/pi-bridge/index.js',
};

interface SetUpOptions {
  /** The public dotfiles repo to apply. */
  chezmoiRepo?: string;
  paths?: WorkspacePaths;
}

/**
 * Checks out the repos, applies the dotfiles, and starts Pi and the project's commands in tmux. Keeps
 * the changes of an earlier start. No text of the config is ever part of a shell script.
 *
 * @throws {Error} If a repo cannot be checked out, or tmux does not start.
 */
export function setUpWorkspace(
  config: BootConfig,
  {chezmoiRepo, paths = POD_PATHS}: SetUpOptions = {},
): void {
  for (const repo of config.repos) {
    const path = join(paths.repos, repo.name);
    checkOut(repo, path);
    if (repo.access === 'branches') {
      protectDefaultBranch(repo, path);
    }
  }
  if (chezmoiRepo) {
    applyDotfiles(chezmoiRepo);
  }

  const extension = join(paths.home, '.pi/agent/extensions/sofa-bridge.js');
  mkdirSync(dirname(extension), {recursive: true});
  rmSync(extension, {force: true});
  symlinkSync(paths.piBridge, extension);
  if (config.instructions !== null) {
    writeFileSync(paths.instructions, config.instructions);
  }

  // Only exists after the first start. Pi then already has the prompt, in its last session
  const startedMarker = join(paths.home, '.local/state/sofa/started');
  startTmux(existsSync(startedMarker) ? {...config, prompt: null} : config, paths);
  mkdirSync(dirname(startedMarker), {recursive: true});
  writeFileSync(startedMarker, '');
}

/**
 * Checks out a repo's branch. The folder can already have others in it, where services have their
 * mounts: they stay in place, as a mount would not follow a new folder.
 */
function checkOut({url, defaultBranch, branch}: BootRepo, path: string): void {
  const git = (...args: string[]) => {
    execFileSync('git', args, {
      cwd: path,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
    });
  };
  const remoteBranch = `refs/heads/${defaultBranch}`;

  mkdirSync(path, {recursive: true});
  if (isCheckedOut(path)) {
    try {
      // Without a depth, which would cut the new commits from those the workspace has
      git('fetch', '--', 'origin', remoteBranch);
    } catch (error) {
      console.error(`Could not update ${path}`, error);
    }
    return;
  }

  // Left by a start that stopped halfway
  rmSync(join(path, '.git'), {recursive: true, force: true});
  git('init', '--quiet');
  git('remote', 'add', '--', 'origin', url);
  git('fetch', '--depth=1', '--', 'origin', remoteBranch);
  // Forced, as a service may already have written where the repo has files
  git('checkout', '--force', '-B', branch, 'FETCH_HEAD', '--');
}

/** Returns whether a folder is a repo with a commit, which it only has once it is checked out. */
function isCheckedOut(path: string): boolean {
  if (!existsSync(join(path, '.git'))) {
    return false;
  }
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {cwd: path, stdio: 'ignore'});
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes Git refuse to push to a repo's default branch or delete it, unless the repo has a `pre-push`
 * hook already. Only catches mistakes: the rules of the repo on GitHub are what protects it.
 */
function protectDefaultBranch({defaultBranch}: BootRepo, path: string): void {
  const hook = join(path, '.git/hooks/pre-push');
  try {
    // At every start, as the project's default branch can change
    execFileSync('git', ['config', 'sofa.protectedRef', `refs/heads/${defaultBranch}`], {
      cwd: path,
    });
    mkdirSync(dirname(hook), {recursive: true});
    writeFileSync(hook, PRE_PUSH_SCRIPT, {flag: 'wx', mode: 0o755});
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      console.error(`Could not protect the default branch of ${path}`, error);
    }
  }
}

/** Applies the dotfiles, except for what needs a key or runs scripts. The workspace works without. */
function applyDotfiles(repo: string): void {
  try {
    execFileSync('chezmoi', ['init', '--apply', '--exclude=encrypted,scripts', '--', repo], {
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: DOTFILES_TIMEOUT_MS,
    });
  } catch (error) {
    console.error('Could not apply the dotfiles', error);
  }
}

/** Starts the tmux session `main` in the first repo, with a window for Pi and one for the project. */
function startTmux(
  {repos, setupCommand, devCommand, prompt}: BootConfig,
  paths: WorkspacePaths,
): void {
  const [startRepo] = repos;
  const folder = startRepo ? join(paths.repos, startRepo.name) : paths.home;

  /** Writes a text to a file, as tmux refuses long commands. Returns its path, or '' without a text. */
  const writeText = (name: string, text: string | null) => {
    if (text === null) {
      return '';
    }
    const path = join(paths.tmp, name);
    writeFileSync(path, text);
    return path;
  };
  // Pi would read a prompt that starts with @ as the name of a file
  const promptPath = writeText('sofa-prompt.md', prompt?.startsWith('@') ? ` ${prompt}` : prompt);
  const setupPath = writeText('sofa-setup.sh', setupCommand);
  const devPath = writeText('sofa-dev.sh', devCommand);

  const commands = [
    ['start-server'],
    ['set-option', '-g', 'remain-on-exit', 'on'],
    [
      ...['new-session', '-d', '-s', 'main', '-n', 'pi', '-c', folder],
      ...['env', `${PRIMARY_TAB_VARIABLE}=1`],
      ...(promptPath ? [`${INITIAL_PROMPT_VARIABLE}=1`] : []),
      ...['bash', '-lc', PI_SCRIPT, 'pi', promptPath],
    ],
  ];
  if (setupPath || devPath) {
    commands.push([
      ...['new-window', '-d', '-t', 'main:', '-n', 'dev', '-c', folder],
      ...['bash', '-lc', DEV_SCRIPT, 'dev', setupPath, devPath],
    ]);
  }
  const args = commands.flatMap((command, index) => {
    const words = command.map(word => escapeTmuxWord(word));
    return index === 0 ? words : [';', ...words];
  });
  execFileSync('tmux', args, {stdio: ['ignore', 'inherit', 'inherit']});
}

/** Escapes a `;` at the end of a word, where tmux would start another command. */
function escapeTmuxWord(word: string): string {
  return word.endsWith(';') ? `${word.slice(0, -1)}\\;` : word;
}
