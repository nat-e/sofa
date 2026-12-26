import {describe, expect, it} from 'vitest';
import {
  type InboxItem,
  InboxItemKindSchema,
  InboxItemSchema,
  InboxResponseSchema,
} from './index.ts';

const WAITING: InboxItem = {
  kind: 'workspace_waiting',
  id: '0197f3a0-0000-7000-8000-000000000000',
  name: 'taxes',
  project: 'life',
  workspaceKind: 'task',
  detail: 'Which year?',
  since: '2026-12-25T10:00:00.000Z',
};
const LOGIN: InboxItem = {
  kind: 'provider_login',
  id: 'openai',
  name: 'openai',
  project: null,
  workspaceKind: null,
  detail: null,
  since: '2026-12-25T10:00:00.000Z',
};

describe('InboxItemSchema', () => {
  it.each(InboxItemKindSchema.options)('accepts the kind %s', kind => {
    expect(InboxItemSchema.parse({...WAITING, kind})).toEqual({...WAITING, kind});
  });

  it('accepts an item without a project, workspace or detail', () => {
    expect(InboxItemSchema.parse(LOGIN)).toEqual(LOGIN);
  });

  it.each(Object.keys(WAITING))('requires %s', field => {
    expect(InboxItemSchema.safeParse({...WAITING, [field]: undefined}).success).toBe(false);
  });

  it.each([
    // Only an alert, not an item
    {kind: 'workspace_wake_limit'},
    {workspaceKind: 'robot'},
    {since: 'yesterday'},
  ])('refuses %j', fields => {
    expect(InboxItemSchema.safeParse({...WAITING, ...fields}).success).toBe(false);
  });
});

describe('InboxResponseSchema', () => {
  it('accepts an empty inbox', () => {
    expect(InboxResponseSchema.parse({items: []})).toEqual({items: []});
  });

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const response = {items: [{...WAITING, addedLater: true}], addedLater: true};

    expect(InboxResponseSchema.parse(response)).toEqual({items: [WAITING]});
  });
});
