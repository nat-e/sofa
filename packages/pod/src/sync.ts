import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import type {PodCommandResult} from '@sofa/contract';
import type {TabReloads} from './agent.ts';
import {syncDotfiles} from './dotfiles.ts';

const TMUX_TIMEOUT_MS = 3_000;

/** The most characters of an error that the control plane takes. */
const MAX_ERROR_LENGTH = 500;

const run = promisify(execFile);

type SyncOutcome = Extract<PodCommandResult, {ok: true}>;

interface SyncWorkspaceOptions {
  home: string;
  /** The URL of the dotfiles repo, if there is one. */
  chezmoiRepo?: string;
  /** Makes the Pi tabs reload their config. */
  reloadTabs: () => Promise<TabReloads>;
}

/** Applies the latest dotfiles, and makes tmux and Pi load them. Never rejects. */
export async function syncWorkspace({
  home,
  chezmoiRepo,
  reloadTabs,
}: SyncWorkspaceOptions): Promise<PodCommandResult> {
  try {
    const chezmoi = await syncDotfiles({home, repoUrl: chezmoiRepo});
    const tmux = await reloadTmux(join(home, '.tmux.conf'));
    return {ok: true, chezmoi, ...tmux, piTabs: await reloadTabs()};
  } catch (error) {
    console.error('Could not sync', error);
    return {ok: false, error: toErrorText(error)};
  }
}

/** Makes tmux load its config, if it runs and has one. */
async function reloadTmux(configPath: string): Promise<Pick<SyncOutcome, 'tmux' | 'tmuxError'>> {
  if (!existsSync(configPath)) {
    return {tmux: 'skipped', tmuxError: null};
  }
  const options = {signal: AbortSignal.timeout(TMUX_TIMEOUT_MS)};
  try {
    await run('tmux', ['list-sessions'], options);
  } catch {
    // It has no server
    return {tmux: 'skipped', tmuxError: null};
  }
  try {
    await run('tmux', ['source-file', '--', configPath], options);
    return {tmux: 'reloaded', tmuxError: null};
  } catch (error) {
    return {tmux: 'error', tmuxError: toErrorText(error)};
  }
}

/** Returns the message of an error on one line, short enough for the control plane. */
function toErrorText(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error)
    .replaceAll(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_ERROR_LENGTH);
  return text || 'Unknown error';
}
