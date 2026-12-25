import {describe, expect, it} from 'vitest';
import {
  ErrorEnvelopeSchema,
  HealthResponseSchema,
  type StatusResponse,
  StatusResponseSchema,
} from './index.ts';

describe('StatusResponseSchema', () => {
  const status: StatusResponse = {
    version: 'dev',
    minCliVersion: '0.1.0',
    database: 'ok',
    paused: false,
    maxLargeWorkspaces: 4,
  };

  it('drops unknown fields, so older CLIs accept newer responses', () => {
    expect(StatusResponseSchema.parse({...status, addedLater: true})).toEqual(status);
  });

  it.each(Object.keys(status))('requires %s', field => {
    expect(StatusResponseSchema.safeParse({...status, [field]: undefined}).success).toBe(false);
  });
});

describe('HealthResponseSchema', () => {
  it.each([
    {ok: true},
    {ok: true, database: 'ok'},
    {ok: false, database: 'error'},
    {ok: false, database: 'ok'},
  ])('accepts %j', health => {
    expect(HealthResponseSchema.parse(health)).toEqual(health);
  });

  it.each([{ok: false}, {ok: true, database: 'error'}])('rejects %j', health => {
    expect(HealthResponseSchema.safeParse(health).success).toBe(false);
  });
});

describe('ErrorEnvelopeSchema', () => {
  it('accepts codes this version does not know', () => {
    const envelope = {error: {code: 'ADDED_LATER', message: 'Something new'}};

    expect(ErrorEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it('keeps the details of invalid fields', () => {
    const details = [{path: 'repos.0.name', message: 'Duplicate name "app"'}];
    const envelope = {error: {code: 'VALIDATION_ERROR', message: 'Invalid project', details}};

    expect(ErrorEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });
});
