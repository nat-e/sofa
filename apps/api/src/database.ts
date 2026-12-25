import {SqlConnectionError, SqlQueryError} from '@prisma/orm-family-sql/errors';
import postgres, {type PostgresClient} from '@prisma/orm-postgres/runtime';
import {contractFromJson} from '@prisma/orm-postgres/static';
import {Client, Pool} from 'pg';
import {log} from './log.ts';
import type {Contract} from './prisma/contract.d.ts';
import contractJson from './prisma/contract.json' with {type: 'json'};

const CONTRACT = contractFromJson<Contract>(contractJson);

/** The SQLSTATE of a statement Postgres canceled, as `statement_timeout` does. */
const QUERY_CANCELED = '57014';

/** The control plane's settings. */
export interface Settings {
  paused: boolean;
  maxLargeWorkspaces: number;
}

/** An error thrown when Postgres cannot be reached, or does not answer in time. */
export class DatabaseUnavailableError extends Error {
  override readonly name = 'DatabaseUnavailableError';
}

/**
 * A client that disconnects when a query reaches `query_timeout`. pg would keep it connected, still
 * waiting for that query, and the pool would hand it out again.
 */
class DisconnectingClient extends Client {
  // biome-ignore lint/suspicious/noExplicitAny: passes the arguments and result of all pg's overloads
  override query(...args: any[]): any {
    const result = Reflect.apply(super.query, this, args);
    if (!(result instanceof Promise)) {
      return result;
    }
    return result.catch((error: Error) => {
      if (error.message === 'Query read timeout') {
        // Destroys the socket at once, since a query is still running. Prisma then sees a lost
        // connection, and the pool drops the client
        void this.end();
      }
      throw error;
    });
  }
}

/** The control plane's Postgres. Connects on first use, and again after Postgres restarts. */
export class Database {
  private readonly pool: Pool;
  private readonly client: PostgresClient<Contract>;
  private closePromise?: Promise<void>;

  constructor(url: string) {
    this.pool = new Pool({
      Client: DisconnectingClient,
      connectionString: url,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 5_000,
      // For when Postgres is too stuck to apply its own timeout
      query_timeout: 6_000,
    });
    // Without a listener, Postgres closing an idle connection would crash Node
    this.pool.on('error', error => {
      log.warn('Idle database connection lost', {error});
    });

    this.client = postgres({
      contract: CONTRACT,
      pg: this.pool,
      log: {
        info(event) {
          log.info('Prisma', {event});
        },
        warn(event) {
          log.warn('Prisma', {event});
        },
        error(event) {
          log.error('Prisma', {event});
        },
      },
    });
  }

  /**
   * Checks that Postgres answers.
   *
   * @throws {DatabaseUnavailableError}
   */
  async ping(): Promise<void> {
    const plan = this.client.raw.sql`SELECT 1`.affectedCount().build();
    await this.run(() => this.client.runtime().execute(plan));
  }

  /**
   * Returns the settings, created with their defaults on first use.
   *
   * @throws {DatabaseUnavailableError}
   */
  async getOrCreateSettings(): Promise<Settings> {
    const settings = this.client.orm.public.Settings.select('paused', 'maxLargeWorkspaces');
    // The upsert is atomic, so concurrent first calls all get the same row. It also writes when the
    // row exists, hence the read before it
    return this.run(
      async () => (await settings.first()) ?? (await settings.upsert({create: {}, update: {}})),
    );
  }

  /** Waits for running queries, then disconnects. Further calls wait for the first one. */
  close(): Promise<void> {
    this.closePromise ??= this.pool.end();
    return this.closePromise;
  }

  /**
   * Runs queries with the Prisma client, and returns their result.
   *
   * @throws {DatabaseUnavailableError} If Postgres does not answer.
   */
  async run<T>(queries: (client: PostgresClient<Contract>) => Promise<T>): Promise<T> {
    try {
      return await queries(this.client);
    } catch (error) {
      if (
        SqlConnectionError.is(error) ||
        (SqlQueryError.is(error) && error.sqlState === QUERY_CANCELED)
      ) {
        throw new DatabaseUnavailableError('Postgres is unavailable', {cause: error});
      }
      throw error;
    }
  }
}
