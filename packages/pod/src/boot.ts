import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {BootConfig} from '@sofa/contract';
import {INSTRUCTIONS_PATH} from './protocol.ts';

const DOTFILES_TIMEOUT_MS = 120_000;

/** Starts Pi with the prompt in the file `$1`, or else in its last session if it has one. */
const PI_SCRIPT = 'if [ -n "$1" ]; then exec pi -- "$(cat -- "$1")"; else exec pi --continue; fi';

/** Runs the command `$1`, then the command `$2` if that succeeds. Both can be empty. */
const DEV_SCRIPT =
  'if [ -n "$1" ]; then bash -c "$1" || exit; fi; if [ -n "$2" ]; then exec bash -c "$2"; fi';

/** Where the parts of a workspace are. */
export interface WorkspacePaths {
  repos: string;
  home: string;
  /** A file that only exists after the first start, once Pi has its prompt. */
  startedMarker: string;
  prompt: string;
  instructions: string;
  /** The bundled Pi extension. */
  piBridge: string;
}

/** The paths in a pod. */
export const POD_PATHS: WorkspacePaths = {
  repos: '/workspace/repos',
  home: '/workspace/home',
  startedMarker: '/workspace/home/.local/state/sofa/started',
  prompt: '/tmp/sofa-prompt.md',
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
    checkOut(repo, join(paths.repos, repo.name));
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

  startTmux(config, paths);
  mkdirSync(dirname(paths.startedMarker), {recursive: true});
  writeFileSync(paths.startedMarker, '');
}

/**
 * Checks out a repo's branch. The folder can already have others in it, where services have their
 * mounts: they stay in place, as a mount would not follow a new folder.
 */
function checkOut({url, defaultBranch, branch}: BootConfig['repos'][number], path: string): void {
  const git = (...args: string[]) => {
    execFileSync('git', args, {
      cwd: path,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
    });
  };
  const fetch = () => {
    git('fetch', '--depth=1', '--', 'origin', `refs/heads/${defaultBranch}`);
  };

  mkdirSync(path, {recursive: true});
  if (isCheckedOut(path)) {
    try {
      fetch();
    } catch (error) {
      console.error(`Could not update ${path}`, error);
    }
    return;
  }

  // Left by a start that stopped halfway
  rmSync(join(path, '.git'), {recursive: true, force: true});
  git('init', '--quiet');
  git('remote', 'add', '--', 'origin', url);
  fetch();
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

  let promptPath = '';
  // After a restart, Pi already has it in its last session
  if (prompt !== null && !existsSync(paths.startedMarker)) {
    promptPath = paths.prompt;
    // Pi would read a prompt that starts with @ as the name of a file
    writeFileSync(promptPath, prompt.startsWith('@') ? ` ${prompt}` : prompt);
  }

  const commands = [
    ['start-server'],
    ['set-option', '-g', 'remain-on-exit', 'on'],
    [
      ...['new-session', '-d', '-s', 'main', '-n', 'pi', '-c', folder],
      ...['bash', '-lc', PI_SCRIPT, 'pi', promptPath],
    ],
  ];
  if (setupCommand !== null || devCommand !== null) {
    commands.push([
      ...['new-window', '-d', '-t', 'main:', '-n', 'dev', '-c', folder],
      ...['bash', '-lc', DEV_SCRIPT, 'dev', setupCommand ?? '', devCommand ?? ''],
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
