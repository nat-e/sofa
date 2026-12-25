import {SqlConnectionError, SqlQueryError} from '@prisma/orm-family-sql/errors';
import postgres, {
  type PostgresClient,
  type PostgresTransactionContext,
  param,
} from '@prisma/orm-postgres/runtime';
import {contractFromJson} from '@prisma/orm-postgres/static';
import {Client, Pool} from 'pg';
import {log} from './log.ts';
import type {Contract} from './prisma/contract.d.ts';
import contractJson from './prisma/contract.json' with {type: 'json'};

const CONTRACT = contractFromJson<Contract>(contractJson);

/** The SQLSTATE of a statement Postgres canceled, as `statement_timeout` does. */
const QUERY_CANCELED = '57014';

/** The SQLSTATE of a row that repeats another one's unique value. */
export const UNIQUE_VIOLATION = '23505';

/** The SQLSTATE of a row that refers to a missing one. */
export const FOREIGN_KEY_VIOLATION = '23503';

/** The SQLSTATE of deleting a row that `ON DELETE RESTRICT` protects, as another one refers to it. */
export const RESTRICT_VIOLATION = '23001';

/** A Prisma transaction. */
export type Transaction = PostgresTransactionContext<Contract>;

/** The part of a database that pg-boss needs: SQL, with a value for each `$1`, `$2`… */
export interface SqlExecutor {
  executeSql(text: string, values?: unknown[]): Promise<{rows: unknown[]}>;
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
  /** The URL, with the password, for libraries that open their own connections. */
  readonly url: string;
  private readonly pool: Pool;
  private readonly client: PostgresClient<Contract>;
  private closePromise?: Promise<void>;

  constructor(url: string) {
    this.url = url;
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
    await this.run(client =>
      client.runtime().execute(client.raw.sql`SELECT 1`.affectedCount().build()),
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

/** Returns what runs SQL in a transaction. Its statements can only return an `id` that is a UUID. */
export function sqlExecutor(transaction: Transaction): SqlExecutor {
  return {
    async executeSql(text, values = []) {
      // Prisma takes the parts of the text around `$1`, `$2`…, and a value for each
      const parts = text.split(/\$\d+/);
      const strings = Object.assign(parts, {raw: parts});
      const params = [...text.matchAll(/\$(\d+)/g)].map(([, index]) =>
        param(values[Number(index) - 1], {codecId: 'pg/text@1'}),
      );
      const plan = transaction.raw.sql(strings, ...params).returnsRow({id: 'pg/uuid@1'});
      return {rows: await transaction.query(plan.build())};
    },
  };
}
