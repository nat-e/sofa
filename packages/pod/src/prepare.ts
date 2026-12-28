import {existsSync} from 'node:fs';
import {mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {type PrepareConfig, PrepareConfigSchema} from '@sofa/contract';
import {createControlPlaneClient} from './agent.ts';
import {serveGitCredentials} from './credential-server.ts';
import {STARTED_MARKER} from './markers.ts';
import {removeTree} from './remove-tree.ts';
import {checkOutLatest} from './repos.ts';
import {requiredVariable} from './required-variable.ts';
import {CommandError, type CommandRunner} from './run-command.ts';
import {forgetDevTools, installDevTools} from './user-settings.ts';

/** The time to install the dev tools of all users, after which the copy goes without the others. */
const DEV_TOOLS_TIMEOUT_MS = 5 * 60_000;

/** The paths that a prepare works with. */
export interface PreparePaths {
  /** The volume that becomes the copy. */
  volume: string;
  /** The folder for the files that no copy needs. */
  tmp: string;
  /** The socket that `sofa-git-credential` connects to. */
  socket: string;
}

/**
 * Prepares a project's copy, as the variables of this process describe it: puts its repos on their
 * default branch and runs its setup command, which gets Git credentials meanwhile, and installs the
 * dev tools of the users. Returns the exit code for this process, and prints why it failed.
 */
export async function runPrepare(paths: PreparePaths, runner: CommandRunner): Promise<number> {
  const config = PrepareConfigSchema.parse(JSON.parse(requiredVariable('SOFA_PREPARE_CONFIG')));
  const controlPlane = createControlPlaneClient(
    requiredVariable('SOFA_API_INTERNAL_URL'),
    requiredVariable('SOFA_PREPARE_TOKEN'),
  );
  // The commands inherit the others
  const {env} = process;
  delete env.SOFA_PREPARE_TOKEN;
  delete env.SOFA_PREPARE_CONFIG;

  const credentials = await serveGitCredentials(paths.socket, controlPlane);
  try {
    await prepareCopy(config, paths, runner);
    return 0;
  } catch (error) {
    console.error('Could not prepare the copy', error);
    return error instanceof CommandError ? (error.exitCode ?? 1) : 1;
  } finally {
    credentials.close();
  }
}

async function prepareCopy(
  {repos, setupCommand, devTools}: PrepareConfig,
  {volume, tmp}: PreparePaths,
  runner: CommandRunner,
): Promise<void> {
  const reposPath = join(volume, 'repos');
  const home = join(volume, 'home');
  await removeOtherRepos(
    reposPath,
    repos.map(({name}) => name),
  );
  for (const {name, url, defaultBranch} of repos) {
    const repo = {url, defaultBranch, branch: defaultBranch};
    await checkOutLatest(repo, join(reposPath, name), runner);
  }

  if (setupCommand !== null) {
    const [startRepo] = repos;
    const folder = startRepo ? join(reposPath, startRepo.name) : home;
    const scriptPath = join(tmp, 'sofa-setup.sh');
    await writeFile(scriptPath, setupCommand);
    // With a login shell, like in a workspace
    await runner.run('bash', ['-lc', 'exec bash "$1"', 'setup', scriptPath], {cwd: folder});
  }

  await installDevTools(devTools, {
    home,
    signal: AbortSignal.any([runner.stopped, AbortSignal.timeout(DEV_TOOLS_TIMEOUT_MS)]),
  });
  runner.stopped.throwIfAborted();
  // Each workspace has those of its own user
  await forgetDevTools(home);

  // A workspace that finds it would not give its prompt to Pi
  await rm(join(volume, STARTED_MARKER), {force: true});
}

/**
 * Deletes the repos that the previous copy had and the project no longer has. Leaves other folders
 * alone, as a service can have its mounts in them.
 */
async function removeOtherRepos(reposPath: string, names: readonly string[]): Promise<void> {
  await mkdir(reposPath, {recursive: true});
  for (const name of await readdir(reposPath)) {
    const path = join(reposPath, name);
    if (!names.includes(name) && existsSync(join(path, '.git'))) {
      await removeTree(path);
    }
  }
}
