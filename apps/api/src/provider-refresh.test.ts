import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FakeOAuth, type TokenAnswer} from '../test/fake-oauth.ts';
import type {StoredProviderCredential} from './provider-crypto.ts';
import {refreshCredential} from './provider-refresh.ts';

const NOW = Date.parse('2026-12-26T10:00:00Z');
const LOGIN: StoredProviderCredential = {access: 'old-access', refresh: 'old-refresh'};
const OPENAI: StoredProviderCredential = {
  ...LOGIN,
  clientId: 'app_1',
  scopes: ['chatgpt.tokens.use.direct'],
};

let oauth: FakeOAuth;

beforeEach(async () => {
  oauth = await FakeOAuth.start();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  oauth.close();
  vi.restoreAllMocks();
});

it('refreshes anthropic with JSON, and takes a minute off the life of the token', async () => {
  expect(await refreshCredential('anthropic', LOGIN)).toEqual({
    status: 'refreshed',
    credential: {access: 'new-access-1', refresh: 'new-refresh-1'},
    expiresAt: new Date(NOW + 28_800_000 - 60_000),
  });
  const [request] = oauth.requests;
  expect(request?.contentType).toBe('application/json');
  expect(JSON.parse(request?.body ?? '')).toEqual({
    grant_type: 'refresh_token',
    client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    refresh_token: 'old-refresh',
  });
});

it('refreshes openai with a form, as the client that it issued', async () => {
  expect(await refreshCredential('openai', OPENAI)).toMatchObject({
    status: 'refreshed',
    credential: {
      access: 'new-access-1',
      refresh: 'new-refresh-1',
      clientId: 'app_1',
      scopes: ['openid', 'chatgpt.tokens.use.direct'],
    },
  });
  const [request] = oauth.requests;
  expect(request?.contentType).toContain('application/x-www-form-urlencoded');
  expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({
    grant_type: 'refresh_token',
    client_id: 'app_1',
    refresh_token: 'old-refresh',
    resource: 'https://api.openai.com/v1',
  });
});

it('refreshes google with a form, and keeps its refresh token and projects', async () => {
  oauth.answer = () => oauth.tokens('google', {refresh_token: undefined});

  expect(await refreshCredential('google', {...LOGIN, projectSegments: 'a|b'})).toMatchObject({
    status: 'refreshed',
    credential: {access: 'new-access-1', refresh: 'old-refresh', projectSegments: 'a|b'},
  });
  const [request] = oauth.requests;
  expect(request?.contentType).toContain('application/x-www-form-urlencoded');
  expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({
    grant_type: 'refresh_token',
    refresh_token: 'old-refresh',
    client_id: expect.stringMatching(/\.apps\.googleusercontent\.com$/),
    client_secret: expect.any(String),
  });
});

describe('a refusal of the login', () => {
  it.each<[TokenAnswer, string]>([
    [[400, {error: 'invalid_grant', error_description: 'secret'}], 'HTTP 400, invalid_grant'],
    [[401, 'secret'], 'HTTP 401'],
    [[401, {error: {code: 'refresh_token_reused'}}], 'HTTP 401, refresh_token_reused'],
    [[400, {error: {type: 'invalid_request_error'}}], 'HTTP 400, invalid_request_error'],
    [[400, {error: 'Secret-Token-123'}], 'HTTP 400'],
    [[403, {error: 'access_denied'}], 'HTTP 403, access_denied'],
  ])('is %j', async (answer, reason) => {
    oauth.answer = () => answer;

    expect(await refreshCredential('openai', OPENAI)).toEqual({status: 'refused', reason});
  });
});

describe('a failure that can pass', () => {
  it.each<[TokenAnswer, string]>([
    [[403, '<html>secret</html>'], 'HTTP 403'],
    [[403, {error: 'rate_limited'}], 'HTTP 403, rate_limited'],
    [[408, ''], 'HTTP 408'],
    [[429, {error: {type: 'rate_limit_error'}}], 'HTTP 429, rate_limit_error'],
    [[503, {error: 'invalid_grant'}], 'HTTP 503, invalid_grant'],
    [[200, 'secret'], 'An answer without valid tokens'],
    [[200, {access_token: 'secret'}], 'An answer without valid tokens'],
  ])('is %j', async (answer, reason) => {
    oauth.answer = () => answer;

    expect(await refreshCredential('anthropic', LOGIN)).toEqual({status: 'failed', reason});
  });

  it('is an access to openai without the right to its API', async () => {
    oauth.answer = () => oauth.tokens('openai', {scope: 'openid'});

    expect(await refreshCredential('openai', OPENAI)).toMatchObject({status: 'failed'});
  });

  it('is a redirect, which never gets the refresh token', async () => {
    oauth.answer = () => [307, '', {location: '/google'}];

    expect(await refreshCredential('anthropic', LOGIN)).toEqual({
      status: 'failed',
      reason: 'No answer (TypeError)',
    });
    expect(oauth.requests).toHaveLength(1);
  });

  it('is an unreachable provider', async () => {
    const error = Object.assign(new Error('secret'), {code: 'ECONNREFUSED'});
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('secret', {cause: error}));

    expect(await refreshCredential('anthropic', LOGIN)).toEqual({
      status: 'failed',
      reason: 'No answer (ECONNREFUSED)',
    });
  });
});
