import {describe, expect, it} from 'vitest';
import {
  CreateEventRuleRequestSchema,
  canonicalizeExternalId,
  EventLabelSchema,
  type EventSource,
  EventTypeSchema,
  IngestEventRequestSchema,
  IngestEventResponseSchema,
  parseLinkRef,
  UpdateEventRuleRequestSchema,
  validationDetails,
  WorkspaceLinkInputSchema,
} from './index.ts';

describe('canonicalizeExternalId', () => {
  it.each<[EventSource, string, string]>([
    ['github', 'Nat-E/Watch_Club#42', 'nat-e/watch_club#42'],
    ['github', ' nat-e/app.js#1 ', 'nat-e/app.js#1'],
    ['linear', 'inf-75', 'INF-75'],
    ['sentry', '6012345678', '6012345678'],
    ['sentry', 'APP-1A', 'app-1a'],
    ['custom', ' Backup:NAS ', 'Backup:NAS'],
  ])('makes the ID of %s %j canonical', (source, id, canonicalId) => {
    expect(canonicalizeExternalId(source, id)).toBe(canonicalId);
  });

  it.each<[EventSource, string]>([
    ['github', 'nat-e/app'],
    ['github', 'app#1'],
    ['github', 'nat-e/app#0'],
    ['github', 'nat-e/app#01'],
    ['github', 'nat-e/app.git#1'],
    ['github', 'nat-e/app.GIT#1'],
    ['github', 'nat-e/.#1'],
    ['github', 'nat-e/..#1'],
    ['github', '-nat/app#1'],
    ['github', 'nat-e/app/more#1'],
    ['linear', '75'],
    ['linear', 'INF-0'],
    ['linear', 'INF 75'],
    ['sentry', ''],
    ['sentry', 'a b'],
    ['sentry', 'a'.repeat(129)],
    ['custom', ' '],
    ['custom', 'a b'],
    ['custom', 'a\u0007b'],
    ['custom', 'a'.repeat(256)],
  ])('refuses the ID of %s %j', (source, id) => {
    expect(canonicalizeExternalId(source, id)).toBeNull();
  });
});

describe('parseLinkRef', () => {
  it.each([
    ['https://github.com/Nat-E/App/pull/42', 'github', 'nat-e/app#42'],
    ['https://github.com/nat-e/app/issues/7/', 'github', 'nat-e/app#7'],
    ['https://github.com/nat-e/app/pull/42#discussion_r1', 'github', 'nat-e/app#42'],
    ['https://linear.app/kotor/issue/INF-75', 'linear', 'INF-75'],
    ['https://linear.app/kotor/issue/inf-75/react-to-events', 'linear', 'INF-75'],
    ['github:nat-e/app#42', 'github', 'nat-e/app#42'],
    ['linear:INF-75', 'linear', 'INF-75'],
    ['sentry:6012345678', 'sentry', '6012345678'],
    [' custom:nas:backup ', 'custom', 'nas:backup'],
  ])('reads %j', (ref, source, externalId) => {
    expect(parseLinkRef(ref)).toEqual({source, externalId});
  });

  it.each([
    '',
    'nat-e/app#42',
    'https://github.com/nat-e/app',
    'https://github.com/nat-e/app/tree/42',
    'https://github.example/nat-e/app/pull/42',
    'https://linear.app/kotor/project/INF-75',
    'gitlab:nat-e/app#42',
    'github:nat-e/app',
    'custom:',
  ])('refuses %j', ref => {
    expect(parseLinkRef(ref)).toBeNull();
  });
});

describe('WorkspaceLinkInputSchema', () => {
  it('makes the ID canonical', () => {
    expect(WorkspaceLinkInputSchema.parse({source: 'linear', externalId: 'inf-75'})).toEqual({
      source: 'linear',
      externalId: 'INF-75',
    });
  });

  it('names the field that does not suit the source', () => {
    const {error} = WorkspaceLinkInputSchema.safeParse({source: 'github', externalId: 'INF-75'});

    expect(error && validationDetails(error)).toEqual([
      {path: 'externalId', message: 'Must be <owner>/<repo>#<number> for github'},
    ]);
  });
});

it('puts the type of an event in lowercase', () => {
  expect(EventTypeSchema.parse(' Issue.Created ')).toBe('issue.created');
});

it.each(['', '.a', 'a b', 'a/b', 'a'.repeat(129)])('refuses the event type %j', type => {
  expect(EventTypeSchema.safeParse(type).success).toBe(false);
});

it.each(['', ' ', 'a\nb', 'a\u0000', 'a'.repeat(129)])('refuses the label %j', label => {
  expect(EventLabelSchema.safeParse(label).success).toBe(false);
});

describe('the requests of event rules', () => {
  const rule = {project: 'life', source: 'linear', eventType: 'issue.created', prompt: 'Look'};

  it('has no label by default', () => {
    expect(CreateEventRuleRequestSchema.parse(rule)).toEqual({...rule, label: null});
  });

  it('can clear the label', () => {
    expect(UpdateEventRuleRequestSchema.parse({label: null})).toEqual({label: null});
  });

  it.each([{}, {label: undefined}, {project: 'life'}, {paused: true}])(
    'refuses the changes %j',
    changes => {
      expect(UpdateEventRuleRequestSchema.safeParse(changes).success).toBe(false);
    },
  );
});

describe('IngestEventRequestSchema', () => {
  const event = {source: 'custom', eventType: 'backup.failed', title: 'The backup failed'};

  it('only needs a source, a type and a title', () => {
    expect(IngestEventRequestSchema.parse(event)).toEqual({...event, labels: []});
  });

  it('makes the external ID canonical', () => {
    const {externalId} = IngestEventRequestSchema.parse({
      ...event,
      source: 'github',
      externalId: 'Nat-E/App#1',
    });

    expect(externalId).toBe('nat-e/app#1');
  });

  it.each([
    ['externalId', {source: 'github', externalId: 'INF-75'}],
    ['eventId', {eventId: 'a b'}],
    ['eventId', {eventId: 'a'.repeat(201)}],
    ['title', {title: ' '}],
    ['body', {body: 'a'.repeat(16_385)}],
    ['body', {body: '\u0000'}],
    ['url', {url: 'a'.repeat(2_049)}],
    ['labels', {labels: Array.from({length: 33}, () => 'a')}],
    ['payload', {payload: {}}],
  ])('refuses an invalid %s', (path, fields) => {
    const {error} = IngestEventRequestSchema.safeParse({...event, ...fields});

    expect(error && validationDetails(error)[0]?.path).toBe(path);
  });
});

it('fills in what the answer to an event leaves out', () => {
  expect(IngestEventResponseSchema.parse({ok: true, outcome: 'deduped'})).toEqual({
    ok: true,
    outcome: 'deduped',
    workspaceId: null,
    ruleId: null,
    reason: null,
  });
});
