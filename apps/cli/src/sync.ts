import {isAutonomousKind, type Workspace, type WorkspaceSyncResponse} from '@sofa/contract';
import {fetchWorkspaces, syncWorkspace} from './api.ts';
import {CliError, PartialFailureError} from './cli-error.ts';
import {pickWorkspace} from './picker.ts';
import {stripControls} from './table.ts';
import type {Terminal} from './terminal.ts';

/** The most workspaces to sync at the same time. */
const MAX_CONCURRENT_SYNCS = 4;

/** The outcome for one of several workspaces, as `--json` prints it. */
type SyncResult =
  | ({ok: true} & WorkspaceSyncResponse)
  | {ok: false; workspaceId: string; name: string; error: string};

type SyncFormat = 'text' | 'json';

interface SyncOptions {
  /** The workspace's name or ID. The user picks one that runs when missing. */
  workspace?: string;
  format: SyncFormat;
}

/**
 * Applies the latest dotfiles to a workspace, and returns what to print: nothing if the user leaves
 * without picking one.
 *
 * @throws {CliError} If the workspace cannot sync, or there is none to pick.
 */
export async function syncOneWorkspace(
  apiUrl: string,
  {workspace, format}: SyncOptions,
  terminal: Terminal,
): Promise<string> {
  const nameOrId = workspace ?? (await pickRunningWorkspace(apiUrl, terminal));
  if (nameOrId === null) {
    return '';
  }
  const response = await syncWorkspace(apiUrl, nameOrId);
  return format === 'json' ? JSON.stringify(response, null, 2) : formatSync(response);
}

async function pickRunningWorkspace(apiUrl: string, terminal: Terminal): Promise<string | null> {
  const workspaces = await fetchRunningWorkspaces(apiUrl);
  if (workspaces.length === 0) {
    throw new CliError('No running workspaces.');
  }
  return pickWorkspace(workspaces, terminal);
}

/**
 * Applies the latest dotfiles to all the workspaces that run, and returns what to print.
 *
 * @throws {PartialFailureError} If some cannot sync, with the outcome of each.
 * @throws {CliError} If the workspaces cannot be listed.
 */
export async function syncAllWorkspaces(apiUrl: string, format: SyncFormat): Promise<string> {
  const queue = (await fetchRunningWorkspaces(apiUrl)).entries();
  const results: SyncResult[] = [];
  const syncNext = async () => {
    for (const [index, workspace] of queue) {
      results[index] = await trySync(apiUrl, workspace);
    }
  };
  await Promise.all(Array.from({length: MAX_CONCURRENT_SYNCS}, syncNext));

  const output = format === 'json' ? JSON.stringify(results, null, 2) : formatResults(results);
  const failureCount = results.filter(({ok}) => !ok).length;
  if (failureCount > 0) {
    throw new PartialFailureError(
      `${failureCount} of ${results.length} workspaces did not sync`,
      output,
    );
  }
  return output;
}

/** Returns the workspaces that can sync: all those that run, except scheduled jobs and triages. */
async function fetchRunningWorkspaces(apiUrl: string): Promise<Workspace[]> {
  const {workspaces} = await fetchWorkspaces(apiUrl, {includeArchived: false});
  return workspaces.filter(({kind, state}) => !isAutonomousKind(kind) && state === 'running');
}

async function trySync(apiUrl: string, {id, name}: Workspace): Promise<SyncResult> {
  try {
    return {ok: true, ...(await syncWorkspace(apiUrl, name))};
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    return {ok: false, workspaceId: id, name, error: error.message};
  }
}

function formatResults(results: readonly SyncResult[]): string {
  if (results.length === 0) {
    return 'No running workspaces.';
  }
  return results
    .map(result =>
      result.ok
        ? formatSync(result)
        : `Could not sync ${result.name}: ${stripControls(result.error)}`,
    )
    .join('\n');
}

/** Returns the outcome of a sync on one line. */
function formatSync({name, chezmoi, tmux, tmuxError, piTabs}: WorkspaceSyncResponse): string {
  const {reloaded, deferred, timedOut} = piTabs;
  return [
    `Synced ${name}: dotfiles ${chezmoi}`,
    tmux === 'error'
      ? `tmux failed (${stripControls(tmuxError ?? 'unknown error')})`
      : `tmux ${tmux}`,
    `${formatTabs(reloaded)} reloaded`,
    ...(deferred > 0 ? [`${formatTabs(deferred)} will reload once idle`] : []),
    ...(timedOut > 0 ? [`${formatTabs(timedOut)} did not answer`] : []),
  ].join(', ');
}

function formatTabs(count: number): string {
  return `${count} Pi ${count === 1 ? 'tab' : 'tabs'}`;
}
