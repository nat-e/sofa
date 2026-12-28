import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {BootConfig, UserSettings} from '@sofa/contract';
import {ensureProviderTokens} from './agent-connection.ts';
import {FROM_PREPARED_MARKER, STARTED_MARKER} from './markers.ts';
import {INSTRUCTIONS_PATH} from './pi-bridge.ts';
import {setUpPi} from './pi-setup.ts';
import {INITIAL_PROMPT_VARIABLE, PRIMARY_TAB_VARIABLE} from './protocol.ts';
import {checkOutLatest, isCheckedOut} from './repos.ts';
import {type CommandLauncher, CommandRunner} from './run-command.ts';
import {writeUserSettings} from './user-settings.ts';

type BootRepo = BootConfig['repos'][number];

/** The script that starts Pi with the prompt in the file `$1`, or else in its last session. */
const PI_SCRIPT = 'if [ -n "$1" ]; then exec pi -- "$(cat -- "$1")"; else exec pi --continue; fi';

/** The script that runs the file `$1`, then the file `$2` if that succeeds. Both can be empty. */
const DEV_SCRIPT =
  'if [ -n "$1" ]; then bash "$1" || exit; fi; if [ -n "$2" ]; then exec bash "$2"; fi';

/** The paths of the parts of a workspace. */
export interface WorkspacePaths {
  /** The folder of the workspace's volume, which has the next two in it. */
  volume: string;
  repos: string;
  home: string;
  /** The folder for the files that only this start needs. */
  tmp: string;
  instructions: string;
  /** The folder of the image with Pi's packages. */
  bakedPi: string;
}

/** The paths in a pod. */
export const POD_PATHS: WorkspacePaths = {
  volume: '/workspace',
  repos: '/workspace/repos',
  home: '/workspace/home',
  tmp: '/tmp',
  instructions: INSTRUCTIONS_PATH,
  bakedPi: '/opt/pi',
};

interface SetUpOptions {
  /** The settings of the workspace's user. None by default. */
  settings?: UserSettings;
  /** The URL of the MCP server with the project's tools, if it has any. */
  mcpUrl?: string | null;
  paths?: WorkspacePaths;
  /** The socket of `sofa-agent`, to wait for the provider tokens. Without it, Pi gets none. */
  socketPath?: string;
}

/**
 * Checks out the repos, writes the user's settings, sets up Pi, and starts it and the project's commands
 * in tmux. Keeps the changes of an earlier start. No text of the config or the settings is ever part of a
 * shell script.
 *
 * @throws {Error} If a repo cannot be checked out, or tmux does not start.
 */
export async function setUpWorkspace(
  config: BootConfig,
  {settings, mcpUrl, paths = POD_PATHS, socketPath}: SetUpOptions = {},
): Promise<void> {
  await writeWorkspace(config, new CommandRunner(), {settings, mcpUrl, paths, socketPath});

  // Only exists after the first start. Pi then already has the prompt, in its last session
  const startedMarker = join(paths.volume, STARTED_MARKER);
  startTmux(existsSync(startedMarker) ? {...config, prompt: null} : config, paths);
  mkdirSync(dirname(startedMarker), {recursive: true});
  writeFileSync(startedMarker, '');
}

/**
 * Checks out the repos, writes the user's settings, sets up Pi, writes the project's instructions and
 * waits for the provider tokens: all that Pi needs before it starts.
 *
 * @throws {CommandError} If a repo cannot be checked out.
 */
export async function writeWorkspace(
  {repos, instructions}: BootConfig,
  runner: CommandLauncher,
  {settings = {}, mcpUrl, paths = POD_PATHS, socketPath}: SetUpOptions = {},
): Promise<void> {
  await checkOutRepos(repos, paths, runner);
  await writeUserSettings(settings, paths.home);
  setUpPi({
    home: paths.home,
    bakedPiPath: paths.bakedPi,
    mcpUrl,
    settings: settings.agents?.pi?.settings,
  });
  if (instructions !== null) {
    writeFileSync(paths.instructions, instructions);
  }
  if (socketPath !== undefined) {
    await ensureProviderTokens(socketPath);
  }
}

/** Returns the folder that Pi and the project's commands start in: the first repo, or the home. */
export function startFolder({repos: [startRepo]}: BootConfig, paths: WorkspacePaths): string {
  return startRepo ? join(paths.repos, startRepo.name) : paths.home;
}

/** Returns a prompt that Pi does not take for the name of a file, which starts with @. */
export function toPiPrompt(prompt: string): string {
  return prompt.startsWith('@') ? ` ${prompt}` : prompt;
}

/**
 * Checks out the branch of each repo. Drops what a folder has only if it comes from the prepared copy,
 * and nobody has worked in it yet.
 */
async function checkOutRepos(
  repos: BootRepo[],
  paths: WorkspacePaths,
  runner: CommandLauncher,
): Promise<void> {
  const fromPreparedMarker = join(paths.volume, FROM_PREPARED_MARKER);
  const isFromPrepared = existsSync(fromPreparedMarker);

  for (const repo of repos) {
    const path = join(paths.repos, repo.name);
    if (isFromPrepared || !(await isCheckedOut(path))) {
      await checkOutLatest(repo, path, runner);
    } else {
      try {
        // Without a depth, which would cut the new commits from those the workspace has
        const args = ['fetch', '--', 'origin', `refs/heads/${repo.defaultBranch}`];
        await runner.run('git', args, {cwd: path});
      } catch (error) {
        console.error(`Could not update ${path}`, error);
      }
    }
  }
  // Before Pi and the user can change anything, as the next start must keep that
  rmSync(fromPreparedMarker, {force: true});
}

/** Starts the tmux session `main` in the first repo, with a window for Pi and one for the project. */
function startTmux(config: BootConfig, paths: WorkspacePaths): void {
  const {setupCommand, devCommand, prompt} = config;
  const folder = startFolder(config, paths);

  /** Writes a text to a file, as tmux refuses long commands. Returns its path, or '' without a text. */
  const writeText = (name: string, text: string | null) => {
    if (text === null) {
      return '';
    }
    const path = join(paths.tmp, name);
    writeFileSync(path, text);
    return path;
  };
  const promptPath = writeText('sofa-prompt.md', prompt === null ? null : toPiPrompt(prompt));
  const setupPath = writeText('sofa-setup.sh', setupCommand);
  const devPath = writeText('sofa-dev.sh', devCommand);

  const commands = [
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
