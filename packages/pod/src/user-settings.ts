import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFile, mkdir, open, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {promisify} from 'node:util';
import type {UserSettings} from '@sofa/contract';
import {checkExit} from './run-command.ts';

/** The folder in the home whose files the image's configs of zsh, tmux and Git load. Sofa owns it. */
const SETTINGS_FOLDER = '.config/sofa';
/** The config of mise in the home that has the dev tools. mise writes it, and Sofa owns it. */
const DEV_TOOLS_CONFIG = '.config/mise/conf.d/10-sofa.toml';
/** The log in the home of the last installation of dev tools. */
const DEV_TOOLS_LOG = '.local/state/sofa/dev-tools.log';

/** The time that each dev tool has, as some are compiled. */
const DEV_TOOL_TIMEOUT_MS = 10 * 60_000;

const run = promisify(execFile);

/**
 * Replaces the files with the user's settings for Git, zsh and tmux, and forgets the dev tools of an
 * earlier start, which `installDevTools` adds again. Only logs an error, as the workspace works without.
 */
export async function writeUserSettings(
  {git = {}, shell, tmux}: UserSettings,
  home: string,
): Promise<void> {
  const folder = join(home, SETTINGS_FOLDER);
  try {
    await rm(folder, {recursive: true, force: true});
    await forgetDevTools(home);
    await mkdir(folder, {recursive: true});
    if (shell !== undefined) {
      await writeFile(join(folder, 'zshrc'), shell);
    }
    if (tmux !== undefined) {
      await writeFile(join(folder, 'tmux.conf'), tmux);
    }
    for (const [key, value] of Object.entries(git)) {
      await run('git', ['config', '--file', join(folder, 'gitconfig'), `user.${key}`, value]);
    }
    // Creates it if there is none, as zsh would then ask the user to configure it
    await appendFile(join(home, '.zshrc'), '');
  } catch (error) {
    console.error("Could not write the user's settings", error);
  }
}

interface InstallOptions {
  home: string;
  /** The signal that ends the installation early. */
  signal?: AbortSignal;
}

/**
 * Installs dev tools one after the other, and adds each to the config of mise. Leaves out one that fails.
 * Never rejects: the errors are in a log in the home.
 */
export async function installDevTools(
  tools: readonly string[],
  {home, signal = new AbortController().signal}: InstallOptions,
): Promise<void> {
  const logPath = join(home, DEV_TOOLS_LOG);
  try {
    await mkdir(dirname(logPath), {recursive: true});
    await using log = await open(logPath, 'w');
    for (const tool of tools) {
      if (signal.aborted) {
        await log.write('Stopped before all tools were installed\n');
        return;
      }
      await log.write(`--- ${tool}\n`);
      try {
        const args = ['use', '--path', join(home, DEV_TOOLS_CONFIG), '--', tool];
        const child = spawn('mise', args, {
          cwd: home,
          // Only here, or mise would trust the config of any repo
          env: {...process.env, MISE_YES: '1'},
          stdio: ['ignore', log.fd, log.fd],
          signal: AbortSignal.any([signal, AbortSignal.timeout(DEV_TOOL_TIMEOUT_MS)]),
        });
        const [code, exitSignal] = await once(child, 'exit');
        checkExit('mise', code, exitSignal);
      } catch (error) {
        await log.write(`Not installed: ${error}\n`);
      }
    }
  } catch (error) {
    console.error('Could not install the dev tools', error);
  }
}

/** Takes the dev tools out of the config of mise, which keeps their files for a later installation. */
export async function forgetDevTools(home: string): Promise<void> {
  await rm(join(home, DEV_TOOLS_CONFIG), {force: true});
}
