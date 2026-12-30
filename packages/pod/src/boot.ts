import {execFileSync} from 'node:child_process';
import {existsSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {WorkspaceConfig} from '@sofa/contract';
import {ensureProviderTokens} from './agent-connection.ts';
import {FROM_PREPARED_MARKER} from './markers.ts';
import {setUpPi} from './pi-setup.ts';
import {buildPromptSections} from './prompt-sections.ts';
import {PRIMARY_TAB_VARIABLE, PROMPT_SECTIONS_PATH} from './protocol.ts';
import {checkOutLatest, isCheckedOut} from './repos.ts';
import {CommandRunner} from './run-command.ts';
import {writeUserSettings} from './user-settings.ts';

type BootRepo = WorkspaceConfig['repos'][number];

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
  /** The file for `pi-bridge` with the sections of Pi's prompt. */
  promptSections: string;
  /** The folder of the image with Pi's packages. */
  bakedPi: string;
}

/** The paths in a pod. */
export const POD_PATHS: WorkspacePaths = {
  volume: '/workspace',
  repos: '/workspace/repos',
  home: '/workspace/home',
  tmp: '/tmp',
  promptSections: PROMPT_SECTIONS_PATH,
  bakedPi: '/opt/pi',
};

interface SetUpOptions {
  /** The URL of the MCP server with the project's tools, if it has any. */
  mcpUrl?: string | null;
  paths?: WorkspacePaths;
  /** The socket of `sofa-agent`, to wait for the provider tokens. Without it, Pi gets none. */
  socketPath?: string;
}

/**
 * Checks out the repos, writes the user's settings, sets up Pi, and starts it and the project's commands
 * in tmux. Keeps the changes of an earlier start, and continues Pi's last session. No text of the config
 * is ever part of a shell script.
 *
 * @throws {Error} If a repo cannot be checked out, or tmux does not start.
 */
export async function setUpWorkspace(
  config: WorkspaceConfig,
  {mcpUrl, paths = POD_PATHS, socketPath}: SetUpOptions = {},
): Promise<void> {
  const {settings} = config;
  await checkOutRepos(config.repos, paths);
  await writeUserSettings(settings, paths.home);
  setUpPi({
    home: paths.home,
    bakedPiPath: paths.bakedPi,
    mcpUrl,
    settings: settings.agents?.pi?.settings,
  });
  writeFileSync(paths.promptSections, JSON.stringify(buildPromptSections(config)));
  if (socketPath !== undefined) {
    await ensureProviderTokens(socketPath);
  }
  startTmux(config, paths);
}

/**
 * Checks out the branch of each repo. Drops what a folder has only if it comes from the prepared copy,
 * and nobody has worked in it yet.
 */
async function checkOutRepos(repos: BootRepo[], paths: WorkspacePaths): Promise<void> {
  const runner = new CommandRunner();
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
function startTmux(
  {repos, setupCommand, devCommand}: WorkspaceConfig,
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
  const setupPath = writeText('sofa-setup.sh', setupCommand);
  const devPath = writeText('sofa-dev.sh', devCommand);

  const commands = [
    [
      ...['new-session', '-d', '-s', 'main', '-n', 'pi', '-c', folder],
      ...['env', `${PRIMARY_TAB_VARIABLE}=1`],
      ...['bash', '-lc', 'exec pi --continue'],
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
