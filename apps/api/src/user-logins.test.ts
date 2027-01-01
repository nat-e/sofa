import {randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {adaId} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {
  LoginRefusedError,
  type LoginSecrets,
  type LoginService,
  LoginUnavailableError,
  type RenewableSecrets,
  UnknownSignInError,
  UserLogins,
} from './user-logins.ts';

/** The address of a service, which must not be in a log. */
const SERVICE = 'https://metorial.example/mcp';
const OTHER_SERVICE = 'https://other.example/mcp';

let database: Database;
let sql: Client;
let userId: string;
let logins: UserLogins;
let service: FakeService;
let alerts: string[];
let onLoginNeeded: (service: string) => Promise<void> | void;
let onSignedIn: (userId: string, service: string) => Promise<void> | void;
let logs: string;

/** A service whose sign-ins give `next`, and whose refreshes give numbered tokens. */
class FakeService implements LoginService {
  readonly key: string;
  readonly refreshLeadMs = 60_000;
  next: LoginSecrets = secretsOf('secret-0');
  refreshed: LoginSecrets[] = [];
  onRefresh: () => Promise<void> = () => Promise.resolve();

  constructor(key: string) {
    this.key = key;
  }

  startSignIn(redirectUri: string, state: string) {
    return Promise.resolve({
      url: `${redirectUri}?state=${state}`,
      finish: () => Promise.resolve({secrets: this.next, account: null}),
    });
  }

  async refresh(secrets: RenewableSecrets): Promise<LoginSecrets> {
    this.refreshed.push(secrets);
    const count = this.refreshed.length;
    await this.onRefresh();
    return {...secrets, ...secretsOf(`secret-${count}`), serviceData: secrets.serviceData};
  }

  end(): Promise<void> {
    return Promise.resolve();
  }
}

/** Returns the secrets of a login whose access token lasts this many seconds. */
function secretsOf(accessToken: string, seconds = 3600): LoginSecrets {
  return {
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    serviceData: {clientId: 'secret-client'},
  };
}

async function signIn(secrets: LoginSecrets, name = SERVICE): Promise<void> {
  service.next = secrets;
  const url = new URL(await logins.startSignIn(userId, name));
  await logins.finishSignIn(userId, url.pathname.split('/').at(-1) ?? '', url.searchParams);
}

beforeEach(async () => {
  logs = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  userId = await adaId(database);
  service = new FakeService('metorial-1');
  const otherService = new FakeService('metorial-2');
  alerts = [];
  onLoginNeeded = name => {
    alerts.push(name);
  };
  onSignedIn = () => undefined;
  logins = new UserLogins({
    database,
    encryptionKey: randomBytes(32),
    callbackUrl: 'https://sofa.example/callback',
    serviceOf: name => (name === SERVICE ? service : otherService),
    onLoginNeeded: (_userId, name) => onLoginNeeded(name),
    onSignedIn: (id, name) => onSignedIn(id, name),
  });
});

afterEach(async () => {
  await logins.drain();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();
  expect(logs).not.toMatch(/secret|metorial\.example/);
});

describe('an access token', () => {
  it('is refreshed once for ten requests at once', async () => {
    await signIn(secretsOf('secret-0', 30));

    const tokens = await Promise.all(
      Array.from({length: 10}, () => logins.getAccessToken(userId, SERVICE)),
    );

    expect(new Set(tokens)).toEqual(new Set(['secret-1']));
    expect(service.refreshed).toMatchObject([
      {refreshToken: 'secret-0-refresh', serviceData: {clientId: 'secret-client'}},
    ]);
    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-1');
    expect(service.refreshed).toHaveLength(1);
  });

  it('is renewed once if the service refused it', async () => {
    await signIn(secretsOf('secret-0'));
    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-0');

    expect(await logins.getAccessToken(userId, SERVICE, 'secret-0')).toBe('secret-1');
    // Another request had the same token
    expect(await logins.getAccessToken(userId, SERVICE, 'secret-0')).toBe('secret-1');

    expect(service.refreshed).toHaveLength(1);
  });

  it.each([
    ['ends soon', 30, null, 'secret-0'],
    ['has ended', -1, null, null],
    ['is refused', 3600, 'secret-0', null],
  ])('without a refresh token that %s', async (_case, seconds, refusedToken, expected) => {
    await signIn({...secretsOf('secret-0', seconds), refreshToken: null});

    const token = await logins.getAccessToken(userId, SERVICE, refusedToken ?? undefined);

    expect(token).toBe(expected);
    expect(service.refreshed).toEqual([]);
    expect(alerts).toEqual(expected === null ? [SERVICE] : []);
  });

  it('is given out if the service did not say when it expires', async () => {
    await signIn({...secretsOf('secret-0'), expiresAt: null});

    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-0');
  });

  it('only comes from the login to the same service', async () => {
    await signIn(secretsOf('secret-0'));

    expect(await logins.getAccessToken(userId, OTHER_SERVICE)).toBeNull();
    await sql.query('UPDATE "UserLogin" SET service = $1', [OTHER_SERVICE]);

    expect(await logins.getAccessToken(userId, OTHER_SERVICE)).toBeNull();
    expect(logs).toContain('Login unreadable');
  });
});

describe('a refresh', () => {
  it('that fails is tried again by the next request, and alerts nobody', async () => {
    await signIn(secretsOf('secret-0', 30));
    service.onRefresh = () => Promise.reject(new LoginUnavailableError('HTTP 503'));

    const results = await Promise.allSettled([
      logins.getAccessToken(userId, SERVICE),
      logins.getAccessToken(userId, SERVICE),
    ]);

    expect(results.map(({status}) => status)).toEqual(['rejected', 'rejected']);
    // Or each request would wait for the service in turn
    expect(service.refreshed).toHaveLength(1);
    service.onRefresh = () => Promise.resolve();
    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-2');
    expect(alerts).toEqual([]);
  });

  it('that is refused alerts once, until the next sign-in', async () => {
    await signIn(secretsOf('secret-0', 30));
    service.onRefresh = () => Promise.reject(new LoginRefusedError('invalid_grant'));

    expect(await logins.getAccessToken(userId, SERVICE)).toBeNull();
    expect(await logins.getAccessToken(userId, SERVICE)).toBeNull();

    expect(service.refreshed).toHaveLength(1);
    expect(alerts).toEqual([SERVICE]);
    expect(await logins.list(userId)).toEqual([
      {service: SERVICE, accountName: null, needsLogin: true},
    ]);
    await signIn(secretsOf('secret-new'));
    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-new');
  });

  it('that is refused asks for a sign-in, also if nobody can be alerted', async () => {
    await signIn(secretsOf('secret-0', 30));
    service.onRefresh = () => Promise.reject(new LoginRefusedError('invalid_grant'));
    onLoginNeeded = name => Promise.reject(new Error(`No alert about ${name}`));

    expect(await logins.getAccessToken(userId, SERVICE)).toBeNull();

    expect(await logins.list(userId)).toMatchObject([{needsLogin: true}]);
    expect(logs).toContain('Listener for a login failed');
  });

  it('never overwrites a sign-in that comes meanwhile', async () => {
    await signIn(secretsOf('secret-0', 30));
    const {promise, resolve} = Promise.withResolvers<void>();
    service.onRefresh = () => promise;
    const requested = logins.getAccessToken(userId, SERVICE);
    await expect.poll(() => service.refreshed).toHaveLength(1);

    const signedIn = signIn(secretsOf('secret-new'));
    resolve();

    expect(await requested).toBe('secret-1');
    await signedIn;
    expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-new');
  });
});

it('tells its listener about each sign-in once it is stored, and does not need it to work', async () => {
  const stored: unknown[] = [];
  onSignedIn = async (id, name) => {
    stored.push([id, name, await logins.list(id)]);
    throw new Error(`No listener for ${name}`);
  };

  await signIn(secretsOf('secret-0'));

  const login = {service: SERVICE, accountName: null, needsLogin: false};
  expect(stored).toEqual([[userId, SERVICE, [login]]]);
  expect(logs).toContain('Listener for a login failed');
});

it('starts no refresh after the end has begun, but waits for all that came before', async () => {
  await signIn(secretsOf('secret-0', 30));
  service.next = secretsOf('secret-new');
  const url = new URL(await logins.startSignIn(userId, SERVICE));
  const {promise, resolve} = Promise.withResolvers<void>();
  service.onRefresh = () => promise;
  const requested = logins.getAccessToken(userId, SERVICE);
  await expect.poll(() => service.refreshed).toHaveLength(1);
  const signedIn = logins.finishSignIn(userId, 'metorial-1', url.searchParams);

  const drained = logins.drain();
  const late = expect(logins.getAccessToken(userId, SERVICE, 'secret-new')).rejects.toThrow(
    LoginUnavailableError,
  );
  resolve();
  await drained;

  expect(logs.match(/Login (refreshed|saved)/g)?.slice(-2)).toEqual([
    'Login refreshed',
    'Login saved',
  ]);
  await Promise.all([requested, signedIn, late]);
  expect(service.refreshed).toHaveLength(1);
  expect(await logins.getAccessToken(userId, SERVICE)).toBe('secret-new');
});

it('does not wait at the end for a user who has not come back', async () => {
  await logins.startSignIn(userId, SERVICE);

  await expect(logins.drain()).resolves.toBeUndefined();
});

it('only takes a sign-in back at the address of its service', async () => {
  const url = new URL(await logins.startSignIn(userId, SERVICE));
  expect(url.pathname).toBe('/callback/metorial-1');

  await expect(logins.finishSignIn(userId, 'metorial-2', url.searchParams)).rejects.toThrow(
    UnknownSignInError,
  );

  await logins.finishSignIn(userId, 'metorial-1', url.searchParams);
  expect(await logins.list(userId)).toMatchObject([{service: SERVICE}]);
});
