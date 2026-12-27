import {describe, expect, it} from 'vitest';
import {
  MAX_COMMAND_ERROR_LENGTH,
  type PodCommandResult,
  PodCommandResultSchema,
  PodCommandSchema,
  type WorkspaceSyncResponse,
  WorkspaceSyncResponseSchema,
} from './sync.ts';

const ID = '0197f3a0-0000-7000-8000-000000000000';
const PI_TABS = {reloaded: 1, deferred: 0, timedOut: 2};
const RESULT: PodCommandResult = {
  ok: true,
  chezmoi: 'applied',
  tmux: 'reloaded',
  tmuxError: null,
  piTabs: PI_TABS,
};

describe('WorkspaceSyncResponseSchema', () => {
  const response: WorkspaceSyncResponse = {
    workspaceId: ID,
    name: 'fix-login',
    chezmoi: 'applied',
    tmux: 'error',
    tmuxError: 'unknown command',
    piTabs: PI_TABS,
  };

  it('accepts an outcome, and ignores the fields a newer API adds', () => {
    expect(WorkspaceSyncResponseSchema.parse({...response, addedLater: 1})).toEqual(response);
  });

  it.each([
    {workspaceId: 'fix-login'},
    {name: '\u001b[31m'},
    {chezmoi: 'error'},
    {tmuxError: undefined},
    {piTabs: {...PI_TABS, reloaded: -1}},
    {piTabs: {...PI_TABS, deferred: 0.5}},
  ])('rejects %j', fields => {
    expect(WorkspaceSyncResponseSchema.safeParse({...response, ...fields}).success).toBe(false);
  });
});

describe('PodCommandSchema', () => {
  it('accepts a sync', () => {
    expect(PodCommandSchema.parse({id: ID, type: 'sync'})).toEqual({id: ID, type: 'sync'});
  });

  it('accepts a request for the files of a build', () => {
    const command = {id: ID, type: 'send-source', buildId: ID, repo: 'app'};
    expect(PodCommandSchema.parse(command)).toEqual(command);
  });

  it.each([
    {},
    {id: ID},
    {id: '1', type: 'sync'},
    {id: ID, type: 'exec'},
    {id: ID, type: 'send-source', buildId: ID},
    {id: ID, type: 'send-source', buildId: ID, repo: '../other'},
    {id: ID, type: 'send-source', buildId: '../other', repo: 'app'},
  ])('rejects %j', command => {
    expect(PodCommandSchema.safeParse(command).success).toBe(false);
  });
});

describe('PodCommandResultSchema', () => {
  it.each<PodCommandResult>([
    RESULT,
    {...RESULT, tmux: 'error', tmuxError: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH)},
    {ok: true, source: 'sent'},
    {ok: false, error: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH)},
  ])('accepts %j', result => {
    expect(PodCommandResultSchema.parse(result)).toEqual(result);
  });

  it.each([
    {...RESULT, ok: undefined},
    {...RESULT, tmux: 'error', tmuxError: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH + 1)},
    {...RESULT, piTabs: undefined},
    {ok: true},
    {ok: false},
    {ok: false, error: ' '},
    {ok: false, error: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH + 1)},
    {...RESULT, unknown: 1},
    {...RESULT, piTabs: {...PI_TABS, unknown: 1}},
    {ok: false, error: 'No access', unknown: 1},
  ])('rejects %j', result => {
    expect(PodCommandResultSchema.safeParse(result).success).toBe(false);
  });
});
