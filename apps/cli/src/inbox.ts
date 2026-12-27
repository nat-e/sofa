import {type InboxItem, type InboxResponse, isAutonomousKind} from '@sofa/contract';
import {formatAge, formatExcerpt, formatTable} from './table.ts';

/** Returns a table of what needs the user, with the command that deals with each item. */
export function formatInbox({items}: InboxResponse): string {
  if (items.length === 0) {
    return 'Inbox is empty.';
  }
  const now = Date.now();
  return formatTable([
    ['KIND', 'NAME', 'PROJECT', 'DETAIL', 'SINCE', 'ACTION'],
    ...items.map(item => [
      item.kind,
      item.name,
      item.project ?? '-',
      formatExcerpt(item.detail ?? '-'),
      formatAge(item.since, now),
      actionFor(item),
    ]),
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
      return workspaceKind !== null && isAutonomousKind(workspaceKind)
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
