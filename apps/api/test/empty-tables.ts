import {Client} from 'pg';
import {beforeEach} from 'vitest';
import {databaseUrl} from '../src/db-url.ts';

beforeEach(async () => {
  const sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await sql.query(
    'TRUNCATE "Project", "User", "ProviderToken", "ReceivedEvent", "LastMac" CASCADE',
  );
  const {rows} = await sql.query("SELECT to_regclass('pgboss.job') AS jobs");
  if (rows[0].jobs !== null) {
    await sql.query('DELETE FROM pgboss.job');
  }
  await sql.end();
});
