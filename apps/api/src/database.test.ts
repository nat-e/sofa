import {Client} from 'pg';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {Database, DatabaseUnavailableError} from './database.ts';
import {databaseUrl} from './db-url.ts';

const DEFAULT_SETTINGS = {paused: false, maxLargeWorkspaces: 4};

let database: Database;
let sql: Client;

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

it('reports an unreachable Postgres', async () => {
  const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');

  await expect(unreachable.ping()).rejects.toThrow();
  await expect(unreachable.getOrCreateSettings()).rejects.toThrow(DatabaseUnavailableError);
});
