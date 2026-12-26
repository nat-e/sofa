import {type IngestEventResponse, parseLinkRef, type WorkspaceLinkInput} from '@sofa/contract';
import {fetchWorkspace} from './api.ts';
import {CliError} from './cli-error.ts';

/**
 * Returns the thing that a `--link` refers to.
 *
 * @throws {CliError} If it is not one.
 */
export function readLinkOption(ref: string): WorkspaceLinkInput {
  const link = parseLinkRef(ref);
  if (!link) {
    throw new CliError(
      `Invalid link "${ref}": it must be the URL of a pull request or issue on GitHub or Linear, or <source>:<ID>, such as sentry:6012345678`,
    );
  }
  return link;
}

/** Returns what became of an event, as a line. */
export async function describeEventResult(
  apiUrl: string,
  {outcome, workspaceId, ruleId, reason}: IngestEventResponse,
): Promise<string> {
  switch (outcome) {
    case 'woke_workspace':
      return `Woke workspace ${await nameOf(apiUrl, workspaceId)}`;
    case 'messaged_workspace': {
      const hint = reason === 'wake_limit' ? ' (wake limit reached)' : '';
      return `Messaged workspace ${await nameOf(apiUrl, workspaceId)}${hint}`;
    }
    case 'queued_triage':
      return `Queued triage ${await nameOf(apiUrl, workspaceId)}`;
    case 'matched_rule':
      return `Matched rule ${ruleId}`;
    case 'no_match':
      return 'No open workspace or rule matches';
    case 'deduped':
      return 'Ignored (deduped)';
    case 'ignored':
      return `Ignored (${reason ?? 'no reason'})`;
  }
}

/** Returns the name of a workspace, or its ID if the API does not answer: the event was sent anyway. */
async function nameOf(apiUrl: string, id: string | null): Promise<string> {
  if (id === null) {
    return 'unknown';
  }
  try {
    return (await fetchWorkspace(apiUrl, id)).name;
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    return id;
  }
}
