import {Client} from 'pg';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {getOrCreateSettings} from './settings-store.ts';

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
  const calls = Array.from({length: 20}, () => getOrCreateSettings(database));

  expect(await Promise.all(calls)).toEqual(
    calls.map(() => ({paused: false, maxLargeWorkspaces: 4})),
  );
  const {rows} = await sql.query('SELECT id FROM "Settings"');
  expect(rows).toEqual([{id: 1}]);
});

it('returns the stored settings without changing them', async () => {
  await sql.query(
    'INSERT INTO "Settings" (paused, "maxLargeWorkspaces", "updatedAt") VALUES (true, 2, NOW())',
  );

  expect(await getOrCreateSettings(database)).toEqual({paused: true, maxLargeWorkspaces: 2});
});

it('refuses a second row of settings', async () => {
  await expect(
    sql.query('INSERT INTO "Settings" (id, "updatedAt") VALUES (2, NOW())'),
  ).rejects.toThrow('settings_single_row');
});
