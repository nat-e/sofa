import {SqlConnectionError} from '@prisma/orm-family-sql/errors';
import postgres from '@prisma/orm-postgres/runtime';
import {contractFromJson} from '@prisma/orm-postgres/static';
import {Pool} from 'pg';
import {log} from './log.ts';
import type {Contract} from './prisma/contract.d.ts';
import contractJson from './prisma/contract.json' with {type: 'json'};

const contract = contractFromJson<Contract>(contractJson);

/** The control plane's settings. */
export interface Settings {
  paused: boolean;
  maxLargeWorkspaces: number;
}

/** Thrown when Postgres cannot be reached. */
export class DatabaseUnavailableError extends Error {
  override readonly name = 'DatabaseUnavailableError';
}

/** The control plane's Postgres. Connects on first use, and again after Postgres restarts. */
export class Database {
  private readonly pool: Pool;
  private readonly client;

  constructor(url: string) {
    this.pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 5_000,
      // For when Postgres is too stuck to apply its own timeout
      query_timeout: 6_000,
    });
    // Without a listener, Postgres closing an idle connection would crash Node
    this.pool.on('error', error => log.warn('Idle database connection lost', {error}));

    this.client = postgres({
      contract,
      pg: this.pool,
      log: {
        info: event => log.info('Prisma', {event}),
        warn: event => log.warn('Prisma', {event}),
        error: event => log.error('Prisma', {event}),
      },
    });
  }

  /** Checks that Postgres answers, and rejects if it does not. */
  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  /**
   * Returns the settings, created with their defaults on first use.
   *
   * @throws {DatabaseUnavailableError}
   */
  async getOrCreateSettings(): Promise<Settings> {
    const settings = this.client.orm.public.Settings.select('paused', 'maxLargeWorkspaces');
    try {
      // The upsert is atomic, so concurrent first calls all get the same row. It also writes when the
      // row exists, hence the read before it
      return (await settings.first()) ?? (await settings.upsert({create: {}, update: {}}));
    } catch (error) {
      if (SqlConnectionError.is(error)) {
        throw new DatabaseUnavailableError('Postgres is unreachable', {cause: error});
      }
      throw error;
    }
  }

  /** Waits for running queries, then disconnects. */
  async close(): Promise<void> {
    await this.pool.end();
  }
}
