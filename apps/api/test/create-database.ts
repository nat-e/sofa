import {execFileSync} from 'node:child_process';
import {Client} from 'pg';
import {databaseUrl} from '../src/db-url.ts';

/**
 * Creates an empty database next to `DATABASE_URL`'s, migrates it as a deploy does, and points
 * `DATABASE_URL` to it for the tests. Returns the function that drops it.
 */
export async function setup(): Promise<() => Promise<void>> {
  const server = new Client({connectionString: databaseUrl()});
  await server.connect();
  const name = `sofa_test_${process.pid}`;
  await server.query(`CREATE DATABASE ${name}`);

  const url = new URL(databaseUrl());
  url.pathname = name;
  process.env.DATABASE_URL = url.href;
  execFileSync('prisma', ['db', 'migrate', '--no-advance-ref'], {stdio: 'inherit'});

  return async () => {
    await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await server.end();
  };
}
