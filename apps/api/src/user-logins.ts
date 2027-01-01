import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import type {Database} from './database.ts';
import {DecryptionError, decrypt, encrypt} from './encryption.ts';
import {describeError, log} from './log.ts';

/** The time a user has to sign in once they have started. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const LoginSecretsSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  serviceData: z.unknown(),
});
/** The secrets that a login needs to work and to be renewed. */
export interface LoginSecrets {
  accessToken: string;
  /** Null if the login ends with its access token. */
  refreshToken: string | null;
  /** When the access token expires, or null if the service did not say. */
  expiresAt: string | null;
  /** The JSON that only the service reads, such as the client that Sofa registered for this login. */
  serviceData: unknown;
}

/** The secrets of a login that can be renewed. */
export interface RenewableSecrets extends LoginSecrets {
  refreshToken: string;
}

/** An account of a user at a service. */
export interface Account {
  id: string;
  name: string;
}

/** A sign-in that waits for the user. */
export interface SignIn {
  /** The page where the user signs in. */
  url: string;
  /**
   * Exchanges what the service added to the callback address for a login, whose account is null if the
   * service does not say. Called once at most.
   */
  finish(answer: URLSearchParams): Promise<{secrets: LoginSecrets; account: Account | null}>;
}

/**
 * A service that users sign in to. Its methods throw `LoginRefusedError` only for a final no, and
 * `LoginUnavailableError` for all other failures. Each must end by itself within seconds.
 */
export interface LoginService {
  /** The name of the service in addresses and logs, which no other one has. Never its URL. */
  readonly key: string;
  /** The life that an access token must have left to be given out, in milliseconds. */
  readonly refreshLeadMs: number;
  /** Starts a sign-in that comes back to `redirectUri` with `state`. */
  startSignIn(redirectUri: string, state: string): Promise<SignIn>;
  /** Renews a login. */
  refresh(secrets: RenewableSecrets): Promise<LoginSecrets>;
  /** Ends a login at the service, if it offers that. */
  end(secrets: LoginSecrets): Promise<void>;
}

/** An error thrown when a service refuses a login for good. Its message has no secret. */
export class LoginRefusedError extends Error {
  override readonly name = 'LoginRefusedError';
}

/** An error thrown when a service does not answer as it should now. Its message has no secret. */
export class LoginUnavailableError extends Error {
  override readonly name = 'LoginUnavailableError';
}

/** An error thrown when a user comes back from a sign-in that is not theirs, or no longer runs. */
export class UnknownSignInError extends Error {
  override readonly name = 'UnknownSignInError';
}

/** A stored login, without its secrets. */
export interface UserLoginState {
  service: string;
  /** The name of the account, or null if the service did not say. */
  accountName: string | null;
  /** Whether the service refused it, until the next sign-in. */
  needsLogin: boolean;
}

interface UserLoginsOptions {
  database: Database;
  /** The key of `parseEncryptionKey`. */
  encryptionKey: Buffer;
  /** The address that browsers come back to, without the last part, which is the service's key. */
  callbackUrl: string;
  /** Returns the service with this name, as `UserLogin.service` has it. */
  serviceOf: (service: string) => LoginService;
  /**
   * The listener for a login that its service refuses. Called once for each login, which waits for it. A
   * failure of it is only logged, as the login is already stored as refused.
   */
  onLoginNeeded: (userId: string, service: string) => Promise<void> | void;
  /** The listener for each sign-in, once its login is stored. A failure of it is only logged. */
  onSignedIn: (userId: string, service: string) => Promise<void> | void;
}

interface PendingSignIn {
  userId: string;
  service: string;
  key: string;
  state: string;
  finish: SignIn['finish'];
  /** In milliseconds since 1970. */
  expiresAt: number;
}

/**
 * The only holder of the logins of users to services. Signs users in, stores the logins encrypted, and
 * renews them. All that changes a login waits for what came before for the same one, as a refresh can end
 * the old tokens at once. Only works in one process.
 */
export class UserLogins {
  private readonly database: Database;
  private readonly encryptionKey: Buffer;
  private readonly callbackUrl: string;
  private readonly serviceOf: (service: string) => LoginService;
  private readonly onLoginNeeded: UserLoginsOptions['onLoginNeeded'];
  private readonly onSignedIn: UserLoginsOptions['onSignedIn'];
  /** The sign-ins that wait for their user, by login. */
  private readonly signIns = new Map<string, PendingSignIn>();
  /** The last task of each login, which never rejects. */
  private readonly lastTasks = new Map<string, Promise<unknown>>();
  /** The requests for a token that run, by login and refused token. */
  private readonly tokenRequests = new Map<string, Promise<string | null>>();
  private isDraining = false;

  constructor({
    database,
    encryptionKey,
    callbackUrl,
    serviceOf,
    onLoginNeeded,
    onSignedIn,
  }: UserLoginsOptions) {
    this.database = database;
    this.encryptionKey = encryptionKey;
    this.callbackUrl = callbackUrl;
    this.serviceOf = serviceOf;
    this.onLoginNeeded = onLoginNeeded;
    this.onSignedIn = onSignedIn;
  }

  /**
   * Returns the page to send the user's browser to. Replaces a sign-in to the same service that still
   * waits for them.
   *
   * @throws {LoginRefusedError}
   * @throws {LoginUnavailableError}
   */
  async startSignIn(userId: string, service: string): Promise<string> {
    const loginService = this.serviceOf(service);
    const {key} = loginService;
    const state = randomBytes(32).toString('base64url');
    const signIn = await loginService.startSignIn(`${this.callbackUrl}/${key}`, state);

    const now = Date.now();
    for (const [login, {expiresAt}] of this.signIns) {
      if (expiresAt <= now) {
        this.signIns.delete(login);
      }
    }
    this.signIns.set(loginName(userId, service), {
      userId,
      service,
      key,
      state,
      finish: answer => signIn.finish(answer),
      expiresAt: now + SIGN_IN_TIMEOUT_MS,
    });
    return signIn.url;
  }

  /**
   * Stores the login of a user who came back to the address of the service with this key, in place of their
   * last one. `answer` is what the service added to the address.
   *
   * @throws {UnknownSignInError} If the user has no such sign-in. One that it belongs to goes on.
   * @throws {LoginRefusedError}
   * @throws {LoginUnavailableError}
   * @throws {DatabaseUnavailableError}
   */
  async finishSignIn(userId: string, key: string, answer: URLSearchParams): Promise<void> {
    const state = answer.get('state');
    const signIn = [...this.signIns.values()].find(
      pending => pending.userId === userId && pending.key === key && pending.state === state,
    );
    if (!signIn || signIn.expiresAt <= Date.now()) {
      throw new UnknownSignInError('No such sign-in');
    }
    const {service} = signIn;
    // Before anything else can run, as it only works once
    this.signIns.delete(loginName(userId, service));

    await this.enqueue(userId, service, async () => {
      const {secrets, account} = await signIn.finish(answer);
      const fields = {
        accountId: account?.id ?? null,
        accountName: account?.name ?? null,
        encryptedSecrets: this.encrypt(userId, service, secrets),
        needsLogin: false,
      };
      await this.database.run(async client =>
        client.orm.public.UserLogin.select('userId').upsert({
          create: {userId, service, ...fields},
          update: fields,
          conflictOn: ['userId', 'service'],
        }),
      );
      log.info('Login saved', {userId, service: key});
    });
    await notifyListener(this.onSignedIn, userId, service, key);
  }

  /**
   * Returns the logins of a user, also those that need a new sign-in.
   *
   * @throws {DatabaseUnavailableError}
   */
  list(userId: string): Promise<UserLoginState[]> {
    return this.database.run(async client =>
      client.orm.public.UserLogin.where({userId})
        .select('service', 'accountName', 'needsLogin')
        .all(),
    );
  }

  /**
   * Forgets the login of a user, if there is one, and ends it at the service if that answers.
   *
   * @throws {DatabaseUnavailableError}
   */
  remove(userId: string, service: string): Promise<void> {
    return this.enqueue(userId, service, async () => {
      const row = await this.findRow(userId, service);
      if (!row) {
        return;
      }
      const loginService = this.serviceOf(service);
      const fields = {userId, service: loginService.key};
      try {
        await loginService.end(this.decrypt(userId, service, row.encryptedSecrets));
      } catch (error) {
        log.warn('Login not ended at its service', {...fields, error});
      }
      await this.database.run(client =>
        client.orm.public.UserLogin.where({userId, service}).deleteAndCount(),
      );
      log.info('Login removed', fields);
    });
  }

  /**
   * Returns an access token that works, after a refresh if needed, or null if the user must sign in. Give
   * it `refusedToken` if the service refused that one: the login is then renewed, unless it already was.
   * Starts no refresh after `drain`.
   *
   * @throws {LoginUnavailableError}
   * @throws {DatabaseUnavailableError}
   */
  getAccessToken(userId: string, service: string, refusedToken?: string): Promise<string | null> {
    // Together, or each would wait for the service in turn while it does not answer
    const requestName = JSON.stringify([userId, service, refusedToken]);
    const running = this.tokenRequests.get(requestName);
    if (running !== undefined) {
      return running;
    }
    const request = this.enqueue(userId, service, () =>
      this.findAccessToken(userId, service, refusedToken),
    ).finally(() => {
      this.tokenRequests.delete(requestName);
    });
    this.tokenRequests.set(requestName, request);
    return request;
  }

  /**
   * Waits for the refreshes that run, as only their answers have the new refresh tokens, and lets no other
   * one start. Does not wait for users who have not come back from a sign-in.
   */
  async drain(): Promise<void> {
    this.isDraining = true;
    await Promise.all(this.lastTasks.values());
  }

  /** Runs a task once all earlier ones of the same login have ended, and returns its result. */
  private enqueue<T>(userId: string, service: string, task: () => Promise<T>): Promise<T> {
    const login = loginName(userId, service);
    const result = (this.lastTasks.get(login) ?? Promise.resolve()).then(() => task());
    this.lastTasks.set(
      login,
      result.catch(() => undefined),
    );
    return result;
  }

  private async findAccessToken(
    userId: string,
    service: string,
    refusedToken?: string,
  ): Promise<string | null> {
    const row = await this.findRow(userId, service);
    if (!row || row.needsLogin) {
      return null;
    }
    const loginService = this.serviceOf(service);
    try {
      const secrets = this.decrypt(userId, service, row.encryptedSecrets);
      const isRefused = secrets.accessToken === refusedToken;
      const lifeMs =
        secrets.expiresAt === null
          ? Number.POSITIVE_INFINITY
          : Date.parse(secrets.expiresAt) - Date.now();
      const {refreshToken} = secrets;
      // One that cannot be renewed is used until its end
      const neededLifeMs = refreshToken === null ? 1 : loginService.refreshLeadMs;
      if (!isRefused && lifeMs >= neededLifeMs) {
        return secrets.accessToken;
      }
      if (refreshToken === null) {
        throw new LoginRefusedError('The access token ended, and there is no refresh token');
      }
      return await this.refresh(userId, service, loginService, {...secrets, refreshToken});
    } catch (error) {
      const fields = {userId, service: loginService.key};
      if (error instanceof DecryptionError) {
        log.error('Login unreadable', {...fields, reason: error.message});
        return null;
      }
      if (error instanceof LoginRefusedError) {
        await this.database.run(client =>
          client.orm.public.UserLogin.where({userId, service}).updateAndCount({needsLogin: true}),
        );
        log.warn('Login refused', {...fields, reason: error.message});
        await notifyListener(this.onLoginNeeded, userId, service, loginService.key);
        return null;
      }
      throw error;
    }
  }

  /** Renews a login, and returns its new access token. */
  private async refresh(
    userId: string,
    service: string,
    loginService: LoginService,
    secrets: RenewableSecrets,
  ): Promise<string> {
    if (this.isDraining) {
      throw new LoginUnavailableError('Sofa is stopping, and could not store a new refresh token');
    }
    const refreshed = await loginService.refresh(secrets);
    await this.database.run(client =>
      client.orm.public.UserLogin.where({userId, service}).updateAndCount({
        encryptedSecrets: this.encrypt(userId, service, refreshed),
      }),
    );
    log.info('Login refreshed', {userId, service: loginService.key});
    return refreshed.accessToken;
  }

  private findRow(
    userId: string,
    service: string,
  ): Promise<{encryptedSecrets: string; needsLogin: boolean} | null> {
    return this.database.run(client =>
      client.orm.public.UserLogin.where({userId, service})
        .select('encryptedSecrets', 'needsLogin')
        .first(),
    );
  }

  private encrypt(userId: string, service: string, secrets: LoginSecrets): string {
    return encrypt(this.encryptionKey, rowName(userId, service), secrets);
  }

  /** @throws {DecryptionError} */
  private decrypt(userId: string, service: string, encryptedSecrets: string): LoginSecrets {
    return decrypt(
      this.encryptionKey,
      rowName(userId, service),
      encryptedSecrets,
      LoginSecretsSchema,
    );
  }
}

/** Tells a listener about a login. Only logs its failure, as what it is about is already stored. */
async function notifyListener(
  listener: (userId: string, service: string) => Promise<void> | void,
  userId: string,
  service: string,
  key: string,
): Promise<void> {
  try {
    await listener(userId, service);
  } catch (error) {
    // Nothing else of the error, which can have the name of the service
    log.error('Listener for a login failed', {userId, service: key, ...describeError(error)});
  }
}

/** Returns the name of a login, which no other one has, as all IDs of users have the same length. */
function loginName(userId: string, service: string): string {
  return `${userId}:${service}`;
}

/** Returns the name that ties the secrets of a login to its row. */
function rowName(userId: string, service: string): string {
  return `user-login:v1:${loginName(userId, service)}`;
}
