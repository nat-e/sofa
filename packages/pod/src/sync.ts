import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {MAX_COMMAND_ERROR_LENGTH, type SyncCommandResult, type TabReloads} from '@sofa/contract';
import {syncDotfiles} from './dotfiles.ts';

const TMUX_TIMEOUT_MS = 3_000;

const run = promisify(execFile);

/** The outcome for tmux, with its error if there is one. */
interface TmuxReload {
  tmux: 'reloaded' | 'skipped' | 'error';
  tmuxError: string | null;
}

interface SyncWorkspaceOptions {
  home: string;
  /** The URL of the dotfiles repo, if there is one. */
  chezmoiRepo?: string;
  /** The URL of the MCP server with the project's tools, if it has any. */
  mcpUrl?: string | null;
  /** Makes the Pi tabs reload their config. */
  reloadTabs: () => Promise<TabReloads>;
}

/** Applies the latest dotfiles, and makes tmux and Pi load them. An error is part of the result. */
export async function syncWorkspace({
  home,
  chezmoiRepo,
  mcpUrl,
  reloadTabs,
}: SyncWorkspaceOptions): Promise<SyncCommandResult> {
  try {
    const chezmoi = await syncDotfiles({home, repoUrl: chezmoiRepo, mcpUrl});
    const tmux = await reloadTmux(join(home, '.tmux.conf'));
    return {ok: true, chezmoi, ...tmux, piTabs: await reloadTabs()};
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    console.error('Could not sync', error);
    return {ok: false, error: toErrorText(error)};
  }
}

/** Makes tmux load its config, if it runs and has one. */
async function reloadTmux(configPath: string): Promise<TmuxReload> {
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
    if (!(error instanceof Error)) {
      throw error;
    }
    return {tmux: 'error', tmuxError: toErrorText(error)};
  }
}

/** Returns the message of an error on one line, short enough for the control plane. */
export function toErrorText({message}: Error): string {
  const text = message
    .replaceAll(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_COMMAND_ERROR_LENGTH);
  return text || 'Unknown error';
}
