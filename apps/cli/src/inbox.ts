import type {InboxItem, InboxResponse} from '@sofa/contract';
import {formatTable} from './table.ts';
import {stripControls} from './workspaces.ts';

const MAX_DETAIL_LENGTH = 60;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Returns a table of what needs the user, with the command that deals with each item. */
export function formatInbox({items}: InboxResponse): string {
  if (items.length === 0) {
    return 'Inbox is empty.';
  }
  const now = Date.now();
  return formatTable([
    ['KIND', 'NAME', 'PROJECT', 'DETAIL', 'SINCE', 'ACTION'],
    ...items.map(item =>
      [
        item.kind,
        item.name,
        item.project ?? '-',
        truncate(stripControls(item.detail ?? '-')),
        formatAge(item.since, now),
        actionFor(item),
      ].map(cell => stripControls(cell)),
    ),
  ]);
}

/** Returns the command that deals with the cause of an item. */
function actionFor({kind, id, name, project, workspaceKind}: InboxItem): string {
  switch (kind) {
    case 'provider_login':
      return `sofa login ${name}`;
    case 'workspace_waiting':
      return `sofa attach ${name}`;
    case 'workspace_failed':
      // A schedule or an event started these, and will start others instead of a retry
      return workspaceKind === 'job' || workspaceKind === 'triage'
        ? `sofa rm ${name}`
        : `sofa retry ${name}`;
    case 'workspace_proposed':
      return `sofa approve ${name}`;
    case 'prepare_failed':
      return `sofa prepare ${name}`;
    case 'schedule_paused':
      return `sofa schedules resume ${project}/${name}`;
    case 'rule_paused':
      // A rule's name can be a label with spaces
      return `sofa rules resume ${id}`;
  }
}

/** Returns the start of a text that is too long, with an ellipsis. */
function truncate(text: string): string {
  // By code points, so as not to cut an emoji in half
  const characters = Array.from(text);
  return characters.length > MAX_DETAIL_LENGTH
    ? `${characters.slice(0, MAX_DETAIL_LENGTH - 1).join('')}…`
    : text;
}

/** Returns how long ago a time was, or its date if it is in the future. */
function formatAge(since: string, now: number): string {
  const age = now - Date.parse(since);
  // The clocks of this machine and the server can differ a little
  if (age < -MINUTE_MS) {
    return new Date(since).toISOString().slice(0, 10);
  }
  if (age < MINUTE_MS) {
    return 'just now';
  }
  if (age < HOUR_MS) {
    return `${Math.floor(age / MINUTE_MS)}m ago`;
  }
  if (age < DAY_MS) {
    return `${Math.floor(age / HOUR_MS)}h ago`;
  }
  return `${Math.floor(age / DAY_MS)}d ago`;
}
