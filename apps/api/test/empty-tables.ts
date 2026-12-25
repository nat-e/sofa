import {Client} from 'pg';
import {beforeEach} from 'vitest';
import {databaseUrl} from '../src/db-url.ts';

beforeEach(async () => {
  const sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  await sql.query('TRUNCATE "Settings", "Project" CASCADE');
  await sql.end();
});
