import {describe, expect, it} from 'vitest';
import {
  PodProviderTokensResponseSchema,
  ProviderListResponseSchema,
  type ProviderStatus,
  type UpsertProviderCredentialsRequest,
  UpsertProviderCredentialsRequestSchema,
} from './index.ts';

const STATUS: ProviderStatus = {
  provider: 'openai',
  status: 'ready',
  expiresAt: '2026-12-26T10:00:00.000Z',
  lastError: null,
  updatedAt: '2026-12-26T09:00:00.000Z',
};
const CREDENTIALS: UpsertProviderCredentialsRequest = {
  access: 'access',
  refresh: 'refresh',
  expiresAt: '2026-12-26T10:00:00.000Z',
};

describe('ProviderListResponseSchema', () => {
  it('drops unknown fields, so older CLIs accept newer responses', () => {
    const response = {providers: [{...STATUS, addedLater: true}], addedLater: true};

    expect(ProviderListResponseSchema.parse(response)).toEqual({providers: [STATUS]});
  });

  it('accepts a subscription without a login', () => {
    const status = {...STATUS, status: 'not_configured', expiresAt: null, updatedAt: null};

    expect(ProviderListResponseSchema.parse({providers: [status]})).toEqual({providers: [status]});
  });

  it.each([{provider: 'openai-codex'}, {status: 'broken'}, {expiresAt: 'tomorrow'}])(
    'refuses %j',
    fields => {
      const response = {providers: [{...STATUS, ...fields}]};

      expect(ProviderListResponseSchema.safeParse(response).success).toBe(false);
    },
  );
});

describe('UpsertProviderCredentialsRequestSchema', () => {
  it.each([{}, {clientId: 'app', scopes: ['openid']}, {projectSegments: ''}])(
    'accepts %j',
    fields => {
      const request = {...CREDENTIALS, ...fields};

      expect(UpsertProviderCredentialsRequestSchema.parse(request)).toEqual(request);
    },
  );

  it.each([
    {access: ''},
    {refresh: ''},
    {access: 'x'.repeat(16_385)},
    {expiresAt: 1_800_000_000},
    {clientId: ''},
    {scopes: ['']},
    {id_token: 'secret'},
  ])('refuses %j', fields => {
    const request = {...CREDENTIALS, ...fields};

    expect(UpsertProviderCredentialsRequestSchema.safeParse(request).success).toBe(false);
  });
});

describe('PodProviderTokensResponseSchema', () => {
  const credential = {type: 'oauth', access: 'access', refresh: '', expires: 1_800_000_000_000};

  it.each([{}, {anthropic: credential}, {google: {...credential, refresh: '|a|a'}}])(
    'accepts %j',
    providers => {
      expect(PodProviderTokensResponseSchema.parse({providers})).toEqual({providers});
    },
  );

  it.each([{mistral: credential}, {openai: {...credential, expires: 1.5}}])(
    'refuses %j',
    providers => {
      expect(PodProviderTokensResponseSchema.safeParse({providers}).success).toBe(false);
    },
  );
});
