import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished} from 'vitest';
import {Database, DatabaseUnavailableError, type Settings} from './database.ts';
import {databaseUrl} from './db-url.ts';

const DEFAULT_SETTINGS: Settings = {paused: false, maxLargeWorkspaces: 4};

let database: Database;
let sql: Client;

/** Returns a database whose connections use other timeouts than the default ones. */
function databaseWithTimeouts(timeouts: {statement_timeout: string; query_timeout: string}) {
  const url = new URL(databaseUrl());
  url.search = new URLSearchParams(timeouts).toString();
  return new Database(url.href);
}

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

it('creates one row of settings when first calls are concurrent', async () => {
  const calls = Array.from({length: 20}, () => database.getOrCreateSettings());

  expect(await Promise.all(calls)).toEqual(calls.map(() => DEFAULT_SETTINGS));
  const {rows} = await sql.query('SELECT id FROM "Settings"');
  expect(rows).toEqual([{id: 1}]);
});

it('returns the stored settings without changing them', async () => {
  await sql.query(
    'INSERT INTO "Settings" (paused, "maxLargeWorkspaces", "updatedAt") VALUES (true, 2, NOW())',
  );

  expect(await database.getOrCreateSettings()).toEqual({paused: true, maxLargeWorkspaces: 2});
});

it('refuses a second row of settings', async () => {
  await expect(
    sql.query('INSERT INTO "Settings" (id, "updatedAt") VALUES (2, NOW())'),
  ).rejects.toThrow('settings_single_row');
});

it('reconnects after Postgres closes its connections', async () => {
  await database.getOrCreateSettings();

  await sql.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()`,
  );

  await expect
    .poll(() => database.getOrCreateSettings().catch(() => null))
    .toEqual(DEFAULT_SETTINGS);
});

describe('when a query waits for a lock', () => {
  beforeEach(async () => {
    await sql.query('BEGIN');
    await sql.query('LOCK TABLE "Settings"');
  });

  it('reports the timeout of Postgres', async () => {
    const impatient = databaseWithTimeouts({statement_timeout: '200', query_timeout: '5000'});
    onTestFinished(() => impatient.close());

    await expect(impatient.getOrCreateSettings()).rejects.toThrow(DatabaseUnavailableError);

    await sql.query('ROLLBACK');
    expect(await impatient.getOrCreateSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('reports its own timeout, and does not reuse the stuck connection', async () => {
    const impatient = databaseWithTimeouts({statement_timeout: '0', query_timeout: '500'});
    onTestFinished(() => impatient.close());

    await expect(impatient.getOrCreateSettings()).rejects.toThrow(DatabaseUnavailableError);

    // The lock still blocks the first connection
    await impatient.ping();
    await sql.query('ROLLBACK');
    expect(await impatient.getOrCreateSettings()).toEqual(DEFAULT_SETTINGS);
  });
});

it('does not report a missing table as an unreachable Postgres', async () => {
  // Every server has this database, which no migration ran on
  const url = new URL(databaseUrl());
  url.pathname = 'postgres';
  const unmigrated = new Database(url.href);
  onTestFinished(() => unmigrated.close());

  await expect(unmigrated.getOrCreateSettings()).rejects.toMatchObject({sqlState: '42P01'});
});

it('closes once', async () => {
  await database.ping();

  await Promise.all([database.close(), database.close()]);
});

it('reports an unreachable Postgres', async () => {
  const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');

  await expect(unreachable.ping()).rejects.toThrow(DatabaseUnavailableError);
  await expect(unreachable.getOrCreateSettings()).rejects.toThrow(DatabaseUnavailableError);
});
