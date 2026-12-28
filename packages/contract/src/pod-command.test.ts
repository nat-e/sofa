import {describe, expect, it} from 'vitest';
import {
  MAX_COMMAND_ERROR_LENGTH,
  type PodCommandResult,
  PodCommandResultSchema,
  PodCommandSchema,
} from './pod-command.ts';

const ID = '0197f3a0-0000-7000-8000-000000000000';

describe('PodCommandSchema', () => {
  it('accepts a request for the files of a build', () => {
    const command = {id: ID, type: 'send-source', buildId: ID, repo: 'app'};
    expect(PodCommandSchema.parse(command)).toEqual(command);
  });

  it.each([
    {},
    {id: ID},
    {id: ID, type: 'exec', buildId: ID, repo: 'app'},
    {id: '1', type: 'send-source', buildId: ID, repo: 'app'},
    {id: ID, type: 'send-source', buildId: ID},
    {id: ID, type: 'send-source', buildId: ID, repo: '../other'},
    {id: ID, type: 'send-source', buildId: '../other', repo: 'app'},
  ])('rejects %j', command => {
    expect(PodCommandSchema.safeParse(command).success).toBe(false);
  });
});

describe('PodCommandResultSchema', () => {
  it.each<PodCommandResult>([{ok: true}, {ok: false, error: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH)}])(
    'accepts %j',
    result => {
      expect(PodCommandResultSchema.parse(result)).toEqual(result);
    },
  );

  it.each([
    {},
    {ok: true, unknown: 1},
    {ok: false},
    {ok: false, error: ' '},
    {ok: false, error: 'a'.repeat(MAX_COMMAND_ERROR_LENGTH + 1)},
    {ok: false, error: 'No access', unknown: 1},
  ])('rejects %j', result => {
    expect(PodCommandResultSchema.safeParse(result).success).toBe(false);
  });
});
