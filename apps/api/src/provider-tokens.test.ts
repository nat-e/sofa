import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type ProviderId,
  type UpsertProviderCredentialsRequest,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {FakeOAuth} from '../test/fake-oauth.ts';
import {adaId, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {Database, DatabaseUnavailableError, PROVIDER_REFRESH_LOCKS} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {requestPrepare} from './prepare-store.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import {decryptCredential} from './provider-crypto.ts';
import {StoredProviderCredentialSchema} from './provider-refresh.ts';
import {ProviderTokenManager} from './provider-tokens.ts';
import {hashToken} from './token.ts';
import {createWorkspace, fillSlots, issueToken} from './workspace-store.ts';

const KEY = randomBytes(32);
const MINUTE_MS = 60_000;
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const NOT_CONFIGURED = {status: 503, body: {error: {code: 'PROVIDER_TOKENS_NOT_CONFIGURED'}}};

let database: Database;
let sql: Client;
let oauth: FakeOAuth;
let manager: ProviderTokenManager;
let privateApp: Hono;
let internalApp: Hono;
let workspaceId: string;
let token: string;
/** The providers of the alerts so far. */
let alerts: ProviderId[];
/** The lines of the log so far. */
let logs: string[];
const managers: ProviderTokenManager[] = [];

type ManagerTimings = Partial<ConstructorParameters<typeof ProviderTokenManager>[0]>;

function createManager(options: ManagerTimings = {}): ProviderTokenManager {
  const created = new ProviderTokenManager({
    database,
    encryptionKey: KEY,
    onProviderLoginNeeded({provider}) {
      alerts.push(provider);
    },
    ...options,
  });
  managers.push(created);
  return created;
}

/** Makes the apps use this manager. */
function serve(providerTokens: ProviderTokenManager | null): void {
  const workspaces = createTestManager(database, new FakeCluster());
  const podCommands = new PodCommandCoordinator();
  privateApp = createPrivateApp({
    database,
    workspaces,
    schedules: workspaces.schedules,
    events: workspaces.events,
    providerTokens,
    version: 'dev',
  });
  internalApp = createInternalApp({
    database,
    github: null,
    providerTokens,
    podCommands,
  });
}

/** Makes the apps use a new manager with these options. */
function useManager(options: ManagerTimings): void {
  manager = createManager(options);
  serve(manager);
}

beforeEach(async () => {
  alerts = [];
  logs = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs.push(String(line));
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  oauth = await FakeOAuth.start();
  useManager({});

  await createProject(database, projectConfig({name: 'life', setupCommand: 'make'}));
  const workspace = await createWorkspace(database, {project: 'life'}, await adaId(database));
  await fillSlots(database, async () => undefined);
  workspaceId = workspace?.id ?? '';
  token = (await issueToken(database, {id: workspaceId, version: 2})) ?? '';
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(created => created.drain(5_000)));
  oauth.close();
  await database.close();
  await sql.end();
  vi.restoreAllMocks();
  expect(logs.join('')).not.toMatch(/(?:old|new)-(?:access|refresh)/);
});

async function call(method: string, path = '', body?: object) {
  const response = await privateApp.request(`/v1/providers${path}`, {
    method,
    headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: body && JSON.stringify(body),
  });
  return {status: response.status, body: await response.json()};
}

/** Returns the time in this many minutes. */
function inMinutes(minutes: number): string {
  return new Date(Date.now() + minutes * MINUTE_MS).toISOString();
}

/** Returns the body that logs in to a provider, whose token lasts this many minutes. */
function login(
  provider: ProviderId,
  minutes = 480,
  fields: Partial<UpsertProviderCredentialsRequest> = {},
): UpsertProviderCredentialsRequest {
  return {
    access: `old-access-${provider}`,
    refresh: `old-refresh-${provider}`,
    expiresAt: inMinutes(minutes),
    ...(provider === 'openai' ? {clientId: 'app_1', scopes: ['openid', DIRECT_SCOPE]} : {}),
    ...fields,
  };
}

/** Logs in to a provider with a token that lasts this many minutes, even if it has expired. */
async function save(
  provider: ProviderId,
  minutes = 480,
  fields: Partial<UpsertProviderCredentialsRequest> = {},
): Promise<void> {
  const {status} = await call('PUT', `/${provider}`, login(provider, /* minutes= */ 480, fields));
  expect(status).toBe(200);
  await sql.query('UPDATE "ProviderToken" SET "expiresAt" = $2 WHERE provider = $1', [
    provider,
    inMinutes(minutes),
  ]);
}

async function readRow(provider: ProviderId) {
  const {rows} = await sql.query('SELECT * FROM "ProviderToken" WHERE provider = $1', [provider]);
  return rows[0];
}

/** Returns the stored credential of a provider. */
async function readCredential(provider: ProviderId) {
  const {encryptedBlob} = await readRow(provider);
  // Another name would lose the logins that are stored already
  const row = `provider-token:v1:${provider}`;
  return decryptCredential(KEY, row, encryptedBlob, StoredProviderCredentialSchema);
}

interface PodRequest {
  etag?: string | null;
  wait?: boolean;
  bearer?: string;
}

async function poll({etag, wait = false, bearer = token}: PodRequest = {}) {
  const response = await internalApp.request(`/internal/provider-tokens${wait ? '?wait=1' : ''}`, {
    headers: {authorization: `Bearer ${bearer}`, ...(etag ? {'if-none-match': etag} : {})},
  });
  const text = await response.text();
  const {status, headers} = response;
  return {
    status,
    etag: headers.get('etag'),
    connection: headers.get('connection'),
    cacheControl: headers.get('cache-control'),
    text,
    body: text === '' ? undefined : JSON.parse(text),
  };
}

/** Starts a request that waits for other tokens than those the pod has now. */
async function startWaiting(): Promise<{answer: ReturnType<typeof poll>; etag: string | null}> {
  const {etag} = await poll();
  const answer = poll({etag, wait: true});
  await sleep(100);
  return {answer, etag};
}

/** Makes the providers answer only once `finish` is called. */
function holdAnswers(): {finish: () => void} {
  const {answer} = oauth;
  const {promise, resolve} = Promise.withResolvers<void>();
  oauth.answer = async request => {
    await promise;
    return answer(request);
  };
  return {finish: resolve};
}

async function waitForRequest(): Promise<void> {
  await expect.poll(() => oauth.requests.length).toBeGreaterThan(0);
}

describe('/v1/providers', () => {
  it('lists every provider with its state, and no token', async () => {
    await save('anthropic', 61);
    await save('openai', 19);
    await sql.query('UPDATE "ProviderToken" SET "encryptedBlob" = \'broken\'');

    const {status, body} = await call('GET');

    expect(status).toBe(200);
    const login = {expiresAt: expect.any(String), lastError: null, updatedAt: expect.any(String)};
    expect(body).toEqual({
      providers: [
        {...login, provider: 'anthropic', status: 'ready'},
        {...login, provider: 'openai', status: 'expiring'},
        {
          provider: 'google',
          status: 'not_configured',
          expiresAt: null,
          lastError: null,
          updatedAt: null,
        },
      ],
    });
  });

  it.each<[ProviderId, number, string]>([
    ['anthropic', 59, 'expiring'],
    ['anthropic', -5, 'expiring'],
    ['openai', 21, 'ready'],
    ['google', 21, 'ready'],
    ['google', 19, 'expiring'],
  ])('shows %s with %i minutes left as %s', async (provider, minutes, status) => {
    await save(provider, minutes);
    const {body} = await call('GET');
    expect(body.providers).toContainEqual(expect.objectContaining({provider, status}));

    await sql.query('UPDATE "ProviderToken" SET "needsLogin" = true');
    expect((await call('GET')).body.providers).toContainEqual(
      expect.objectContaining({provider, status: 'needs_login'}),
    );
  });

  it('stores a login encrypted, with its expiry as sent', async () => {
    const request = login('openai');

    const {status, body} = await call('PUT', '/openai', request);

    expect(status).toBe(200);
    expect(body).toEqual({
      provider: 'openai',
      status: 'ready',
      expiresAt: request.expiresAt,
      lastError: null,
      updatedAt: expect.any(String),
    });
    const row = await readRow('openai');
    expect(row.expiresAt.toISOString()).toBe(request.expiresAt);
    expect(JSON.stringify(row)).not.toContain('old-');
    const {access, refresh, clientId, scopes} = request;
    expect(await readCredential('openai')).toEqual({access, refresh, clientId, scopes});
  });

  it.each<[ProviderId, object, string]>([
    ['anthropic', {expiresAt: '2020-01-01T00:00:00Z'}, 'expiresAt'],
    ['anthropic', {access: 'same', refresh: 'same'}, 'access'],
    ['anthropic', {refresh: ''}, 'refresh'],
    ['anthropic', {other: 1}, 'other'],
    ['openai', {clientId: undefined}, 'clientId'],
    ['openai', {scopes: undefined}, 'scopes'],
    ['openai', {scopes: ['openid']}, 'scopes'],
    ['google', {refresh: '|proj'}, 'refresh'],
    ['google', {refresh: '|proj|proj'}, 'refresh'],
    ['google', {refresh: 'claustrum-tombstone:v1:abc'}, 'refresh'],
    ['google', {access: 'same', refresh: 'same|proj'}, 'access'],
    ['google', {access: 'same|proj', refresh: 'same|proj'}, 'access'],
    ['google', {projectSegments: 'old-refresh-google'}, 'projectSegments'],
    ['google', {projectSegments: 'proj|x-old-refresh-google'}, 'projectSegments'],
    ['google', {refresh: 'same|same'}, 'projectSegments'],
    ['google', {projectSegments: 'a|'}, 'projectSegments'],
    ['google', {projectSegments: '|a'}, 'projectSegments'],
    ['google', {projectSegments: 'a|b|c'}, 'projectSegments'],
    ['google', {refresh: 'old-refresh|a|b|c'}, 'projectSegments'],
  ])('refuses the %s login %j', async (provider, fields, path) => {
    const {status, body} = await call('PUT', `/${provider}`, {...login(provider), ...fields});

    expect(status).toBe(400);
    expect(body.error).toMatchObject({code: 'VALIDATION_ERROR', details: [{path}]});
    expect(await readRow(provider)).toBeUndefined();
  });

  it.each(['PUT', 'DELETE'])('refuses to %s an unknown provider', async method => {
    const {status, body} = await call(method, '/openai-codex', login('openai'));

    expect(status).toBe(400);
    expect(body.error).toMatchObject({code: 'VALIDATION_ERROR', details: [{path: 'provider'}]});
  });

  it.each([
    [{}, ''],
    [{refresh: 'old-refresh|'}, ''],
    [{refresh: 'old-refresh|one'}, '|one|one'],
    [{refresh: 'old-refresh|one|two'}, '|one|two'],
    [{projectSegments: 'three'}, '|three|three'],
    [{refresh: 'old-refresh|one|two', projectSegments: ''}, '|one|two'],
    [{refresh: 'old-refresh|one|two', projectSegments: 'three|four'}, '|three|four'],
  ])('gives pods the projects of the google login %j as %j', async (fields, refresh) => {
    await save('google', /* minutes= */ 480, fields);

    expect((await readCredential('google')).refresh).toMatch(/^old-refresh(?:-google)?$/);
    expect((await poll()).body.providers.google.refresh).toBe(refresh);
  });

  it('deletes a login once', async () => {
    await save('google');

    const deleted = await call('DELETE', '/google');
    expect(deleted).toMatchObject({status: 200, body: {status: 'not_configured'}});
    expect(await readRow('google')).toBeUndefined();
    expect(await call('DELETE', '/google')).toMatchObject({
      status: 404,
      body: {error: {code: 'NOT_FOUND'}},
    });
  });

  it('says that there is no key', async () => {
    serve(null);

    expect(await call('GET')).toMatchObject(NOT_CONFIGURED);
    expect(await call('PUT', '/openai', login('openai'))).toMatchObject(NOT_CONFIGURED);
    expect(await call('DELETE', '/openai')).toMatchObject(NOT_CONFIGURED);
    expect(await poll()).toMatchObject(NOT_CONFIGURED);
  });
});

describe('a refresh', () => {
  it('replaces both tokens of the logins that need it, and only those', async () => {
    await save('anthropic', 59);
    await save('openai', 21);
    await save('google', 19, {projectSegments: 'one'});
    const {revision} = await readRow('anthropic');

    manager.start();

    await expect.poll(async () => (await readCredential('google')).access).toMatch(/^new-/);
    await expect.poll(async () => (await readCredential('anthropic')).access).toMatch(/^new-/);
    expect(oauth.requests.map(({provider}) => provider).sort()).toEqual(['anthropic', 'google']);
    const row = await readRow('anthropic');
    expect(row.revision).not.toBe(revision);
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 478 * MINUTE_MS);
    expect((await readCredential('anthropic')).refresh).toMatch(/^new-refresh/);
    expect((await readCredential('google')).projectSegments).toBe('one|one');
  });

  it('comes regularly', async () => {
    useManager({intervalMs: 50});
    manager.start();
    await sleep(100);
    expect(oauth.requests).toEqual([]);

    await save('anthropic', 10);

    await waitForRequest();
  });

  it('happens once for several requests at the same time', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();

    const polls = [poll(), poll(), poll()];
    manager.start();
    await waitForRequest();
    await sleep(200);
    finish();

    for (const {body} of await Promise.all(polls)) {
      expect(body.providers.anthropic.access).toBe('new-access-1');
    }
    expect(oauth.requests).toHaveLength(1);
  });

  it('happens once for several processes, which all get the result', async () => {
    await save('anthropic', 1);
    const otherDatabase = new Database(databaseUrl());
    onTestFinished(() => otherDatabase.close());
    const other = createManager({database: otherDatabase});
    onTestFinished(() => other.drain(5_000));
    const {finish} = holdAnswers();
    const request = {wait: false, signal: new AbortController().signal};

    const first = poll();
    await waitForRequest();
    const second = other.getPodTokens(workspaceId, request);
    await sleep(200);
    finish();

    expect((await first).body.providers.anthropic.access).toBe('new-access-1');
    expect(await second).toMatchObject({
      tokens: {providers: {anthropic: {access: 'new-access-1'}}},
    });
    expect(oauth.requests).toHaveLength(1);
  });

  it('gives up for now when another process keeps the lock', async () => {
    await save('anthropic', 1);
    const held = Promise.withResolvers<void>();
    const holding = database.tryWithAdvisoryLock(
      PROVIDER_REFRESH_LOCKS.anthropic,
      () => held.promise,
    );
    await sleep(100);

    expect((await poll()).body.providers.anthropic.access).toBe('old-access-anthropic');

    expect(oauth.requests).toEqual([]);
    held.resolve();
    await holding;
  });

  it('is stored even if Postgres does not answer at first', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    vi.spyOn(database, 'run').mockRejectedValueOnce(new DatabaseUnavailableError('Down'));
    finish();

    await expect
      .poll(async () => (await readCredential('anthropic')).refresh)
      .toBe('new-refresh-1');
  });

  it('never keeps a transaction open', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    const {rows} = await sql.query(
      `SELECT state FROM pg_stat_activity
       WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    expect(rows).toEqual([]);
    finish();
  });

  it('does not overwrite a login that comes meanwhile', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    await save('anthropic', 480, {access: 'old-access-2', refresh: 'old-refresh-2'});
    finish();
    await manager.drain(5_000);

    expect(await readCredential('anthropic')).toEqual({
      access: 'old-access-2',
      refresh: 'old-refresh-2',
    });
  });

  it('does not overwrite a login after a logout, whose tokens pods then get', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();
    const {rows} = await sql.query('SELECT revision FROM "ProviderToken"');

    await call('DELETE', '/anthropic');
    await save('anthropic', 1);
    finish();
    await manager.drain(5_000);

    expect((await readCredential('anthropic')).access).toBe('old-access-anthropic');
    expect((await readRow('anthropic')).revision).not.toBe(rows[0].revision);
  });

  it('does not bring back a login that is deleted meanwhile', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    await call('DELETE', '/anthropic');
    finish();
    await manager.drain(5_000);

    expect(await readRow('anthropic')).toBeUndefined();
  });

  it('leaves out a login that cannot be decrypted', async () => {
    await save('anthropic', 1);
    await save('openai', 1);
    await sql.query(
      'UPDATE "ProviderToken" SET "encryptedBlob" = \'v1:broken\' WHERE provider = \'openai\'',
    );

    const {status, body} = await poll();

    expect(status).toBe(200);
    expect(Object.keys(body.providers)).toEqual(['anthropic']);
    expect(body.providers.anthropic.access).toBe('new-access-1');
    expect(logs.join('')).toContain('"Provider login unreadable","provider":"openai"');
    expect(alerts).toEqual([]);
  });
});

describe('a refused refresh', () => {
  beforeEach(() => {
    oauth.answer = () => [400, {error: 'invalid_grant', error_description: 'old-refresh'}];
  });

  it('alerts the user once, and is not tried again', async () => {
    await save('openai', 4);
    useManager({intervalMs: 30});
    manager.start();

    await expect.poll(() => alerts).toEqual(['openai']);
    await sleep(200);

    expect(alerts).toEqual(['openai']);
    expect(oauth.requests).toHaveLength(1);
    const inbox = await privateApp.request('/v1/inbox', {
      headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    });
    expect(await inbox.json()).toEqual({
      items: [
        {
          kind: 'provider_login',
          id: 'openai',
          name: 'openai',
          project: null,
          detail: 'Refresh refused: HTTP 400, invalid_grant',
          since: (await readRow('openai')).updatedAt.toISOString(),
        },
      ],
    });
  });

  it('leaves pods the token until it expires, and a login repairs them', async () => {
    await save('openai', 4);
    const first = await poll();
    expect(first.body.providers.openai.access).toBe('old-access-openai');
    const waiting = poll({etag: first.etag, wait: true});
    await sleep(100);

    await save('openai', 480, {access: 'old-access-2'});

    const answer = await waiting;
    expect(answer.status).toBe(200);
    expect(answer.body.providers.openai.access).toBe('old-access-2');
    expect((await call('GET')).body.providers[1]).toMatchObject({status: 'ready', lastError: null});
    const inbox = await privateApp.request('/v1/inbox', {
      headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    });
    expect(await inbox.json()).toEqual({items: []});
  });

  it('does not concern a login that comes meanwhile', async () => {
    await save('openai', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    await save('openai');
    finish();
    await manager.drain(5_000);

    expect(await readRow('openai')).toMatchObject({needsLogin: false, lastError: null});
    expect(alerts).toEqual([]);
  });
});

describe('a failed refresh', () => {
  beforeEach(() => {
    oauth.answer = () => [503, 'old-refresh'];
  });

  it('keeps the login, and waits longer after each failure', async () => {
    useManager({backoffMs: [50, 400]});
    await save('anthropic', 1);
    const before = await readRow('anthropic');

    await poll();
    await poll();
    expect(oauth.requests).toHaveLength(1);
    await expect.poll(() => oauth.requests.length, {interval: 10}).toBe(2);
    await sleep(200);
    expect(oauth.requests).toHaveLength(2);

    const after = await readRow('anthropic');
    expect(after.lastError).toBe('Refresh failed: HTTP 503');
    expect({...after, lastError: null, updatedAt: before.updatedAt}).toEqual(before);
    expect(alerts).toEqual([]);

    oauth.answer = ({provider}) => oauth.tokens(provider);
    await expect.poll(async () => (await readRow('anthropic')).lastError).toBeNull();
    expect(oauth.requests).toHaveLength(3);
  });

  it.each(['login', 'logout and login'])('is forgotten after a %s', async action => {
    await save('anthropic', 1);
    await poll();
    expect(oauth.requests).toHaveLength(1);

    if (action === 'logout and login') {
      await call('DELETE', '/anthropic');
    }
    await save('anthropic', 1);
    oauth.answer = ({provider}) => oauth.tokens(provider);

    expect((await poll()).body.providers.anthropic.access).toBe('new-access-2');
  });

  it('does not concern a login that comes meanwhile', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    const polling = poll();
    await waitForRequest();
    await save('anthropic', 1);
    finish();
    await polling;
    expect((await readRow('anthropic')).lastError).toBeNull();

    oauth.answer = ({provider}) => oauth.tokens(provider);
    expect((await poll()).body.providers.anthropic.access).toBe('new-access-2');
  });
});

describe('/internal/provider-tokens', () => {
  it('has access tokens only', async () => {
    await save('anthropic');
    await save('openai');
    await save('google', 59, {projectSegments: 'one'});

    const {status, etag, cacheControl, body, text} = await poll();

    expect(status).toBe(200);
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(cacheControl).toBe('no-store');
    const credential = {type: 'oauth', refresh: '', expires: expect.any(Number)};
    expect(body).toEqual({
      providers: {
        anthropic: {...credential, access: 'old-access-anthropic'},
        openai: {
          ...credential,
          access: 'old-access-openai',
          clientId: 'app_1',
          scopes: ['openid', DIRECT_SCOPE],
        },
        google: {...credential, access: 'old-access-google', refresh: '|one|one'},
      },
    });
    expect(text).not.toContain('old-refresh');
  });

  it.each<[ProviderId, object]>([
    ['openai', {clientId: 'app-old-refresh-openai'}],
    ['openai', {access: 'jwt.old-refresh-openai'}],
    ['google', {access: 'jwt.old-refresh-google'}],
    ['openai', {refresh: 'quoted"refresh', clientId: 'quoted"refresh'}],
  ])('refuses to send a refresh token in %s %j', async (provider, fields) => {
    await save(provider, 480, fields);

    const {status, text} = await poll();

    expect(status).toBe(500);
    expect(text).not.toContain('refresh');
    // The log of requests must not have it either
    expect(logs.join('')).not.toContain('quoted');
  });

  it('is empty without a login', async () => {
    expect(await poll()).toMatchObject({status: 200, body: {providers: {}}});
  });

  it('leaves out a token once it has expired, with another ETag', async () => {
    await save('anthropic');
    await sql.query('UPDATE "ProviderToken" SET "needsLogin" = true');
    const {etag} = await poll();

    await sql.query('UPDATE "ProviderToken" SET "expiresAt" = now()');

    expect(await poll({etag})).toMatchObject({status: 200, body: {providers: {}}});
  });

  it('is unchanged for a pod that has it, whichever process it asks', async () => {
    await save('anthropic');
    const {etag} = await poll();
    expect(await poll({etag})).toMatchObject({status: 304, text: '', connection: null});

    useManager({});
    expect((await poll({etag})).status).toBe(304);
  });

  it('waits only for tokens that Pi could not use', async () => {
    await save('anthropic', 6);
    await save('openai', 4);
    const answered = Promise.withResolvers<void>();
    const {answer} = oauth;
    oauth.answer = async request => {
      if (request.provider === 'anthropic') {
        await answered.promise;
      }
      return answer(request);
    };

    const {body, etag} = await poll();

    expect(body.providers.openai.access).toMatch(/^new-/);
    expect(body.providers.anthropic.access).toBe('old-access-anthropic');
    const waiting = poll({etag, wait: true});
    answered.resolve();
    expect((await waiting).body.providers.anthropic.access).toMatch(/^new-/);
  });

  it('does not wait for long, and still stores what comes later', async () => {
    useManager({urgentRefreshMs: 50});
    await save('anthropic', 1);
    const {finish} = holdAnswers();

    expect((await poll()).body.providers.anthropic.access).toBe('old-access-anthropic');

    finish();
    await expect.poll(async () => (await readCredential('anthropic')).access).toMatch(/^new-/);
  });

  it.each(['queued', 'sleeping', 'asleep', 'failed', 'archived'])(
    'refuses a workspace that is %s',
    async state => {
      await sql.query('UPDATE "Workspace" SET state = $1', [state]);

      expect(await poll()).toMatchObject({status: 401, body: {error: {code: 'UNAUTHORIZED'}}});
    },
  );

  it('refuses a prepare', async () => {
    await requestPrepare(database, 'life', {fresh: false});
    await sql.query(
      `UPDATE "Project" SET "preparingRunId" = gen_random_uuid(), "preparingStartedAt" = now(),
       "prepareTokenHash" = $1`,
      [hashToken('prepare-token')],
    );

    expect((await poll({bearer: 'prepare-token'})).status).toBe(401);
  });

  it('is only logged when it fails', async () => {
    await poll();
    expect(logs.join('')).not.toContain('/internal/provider-tokens');

    await poll({bearer: 'other'});
    expect(logs.join('')).toContain('/internal/provider-tokens');
  });
});

describe('a pod that waits', () => {
  it('gets other tokens at once after a login and a logout', async () => {
    const first = await startWaiting();
    await save('anthropic');
    expect((await first.answer).body.providers.anthropic.access).toBe('old-access-anthropic');

    const second = await startWaiting();
    await call('DELETE', '/anthropic');
    const {status, body, etag} = await second.answer;
    expect([status, body]).toEqual([200, {providers: {}}]);
    expect(etag).not.toBe(second.etag);
  });

  it('gets the tokens at once if it has others', async () => {
    await save('anthropic');

    expect((await poll({wait: true})).status).toBe(200);
    expect((await poll({wait: true, etag: '"old"'})).status).toBe(200);
  });

  it('gets no answer while nothing changes', async () => {
    useManager({holdMs: 150});
    const {answer} = await startWaiting();

    expect(await answer).toMatchObject({status: 304, connection: null});
  });

  it('gets an answer at once if it has already disconnected', async () => {
    const {etag} = await poll();
    const request = {knownEtag: etag ?? '', wait: true, signal: AbortSignal.abort()};

    const answer = await Promise.race([manager.getPodTokens(workspaceId, request), sleep(1_000)]);

    expect(answer).toEqual({status: 'unchanged'});
  });

  it('replaces its last request', async () => {
    const {answer, etag} = await startWaiting();
    const next = poll({etag, wait: true});

    expect((await answer).status).toBe(304);
    await save('anthropic');
    expect((await next).status).toBe(200);
  });

  it('is refused once its workspace stops', async () => {
    const {answer} = await startWaiting();
    manager.revokeWorkspace('0197f3a0-0000-7000-8000-000000000009');
    expect(await Promise.race([answer, sleep(100)])).toBeUndefined();

    manager.revokeWorkspace(workspaceId);

    expect(await answer).toMatchObject({status: 401, body: {error: {code: 'UNAUTHORIZED'}}});
  });

  it('connects to another API once this one stops', async () => {
    const {answer, etag} = await startWaiting();

    manager.close();

    expect(await answer).toMatchObject({status: 304, connection: 'close'});
    expect(await poll({etag, wait: true})).toMatchObject({status: 304, connection: 'close'});
  });
});

describe('the end of the API', () => {
  it('waits for the refresh that runs, and starts no other one', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();

    manager.close();
    await save('openai', 1);
    await poll();
    const stopping = manager.drain(5_000);
    expect(await Promise.race([stopping.then(() => 'stopped'), sleep(100)])).toBeUndefined();
    finish();
    await stopping;

    expect((await readCredential('anthropic')).refresh).toBe('new-refresh-1');
    expect(oauth.requests).toHaveLength(1);
  });

  it('does not wait for longer than it may', async () => {
    await save('anthropic', 1);
    const {finish} = holdAnswers();
    manager.start();
    await waitForRequest();
    const startedAt = performance.now();

    await manager.drain(100);

    expect(performance.now() - startedAt).toBeLessThan(2_000);
    finish();
  });
});
