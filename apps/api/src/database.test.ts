import {ProjectConfigSchema, type Settings} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {Database, DatabaseUnavailableError, type Transaction, withSavepoint} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createProject} from './project-store.ts';
import {getOrCreateSettings} from './settings-store.ts';

const DEFAULT_SETTINGS: Settings = {paused: false, maxLargeWorkspaces: 4};
const LOCK_KEY = 1234;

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

it('reconnects after Postgres closes its connections', async () => {
  await getOrCreateSettings(database);

  await sql.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()`,
  );

  await expect
    .poll(() => getOrCreateSettings(database).catch(() => null))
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

    await expect(getOrCreateSettings(impatient)).rejects.toThrow(DatabaseUnavailableError);

    await sql.query('ROLLBACK');
    expect(await getOrCreateSettings(impatient)).toEqual(DEFAULT_SETTINGS);
  });

  it('reports its own timeout, and does not reuse the stuck connection', async () => {
    const impatient = databaseWithTimeouts({statement_timeout: '0', query_timeout: '500'});
    onTestFinished(() => impatient.close());

    await expect(getOrCreateSettings(impatient)).rejects.toThrow(DatabaseUnavailableError);

    // The lock still blocks the first connection
    await impatient.ping();
    await sql.query('ROLLBACK');
    expect(await getOrCreateSettings(impatient)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('tryWithAdvisoryLock', () => {
  /** Returns how many connections hold the lock. */
  async function countLocks(): Promise<number | null> {
    const {rowCount} = await sql.query(
      `SELECT FROM pg_locks JOIN pg_database ON pg_database.oid = pg_locks.database
       WHERE locktype = 'advisory' AND objid = $1 AND granted AND datname = current_database()`,
      [LOCK_KEY],
    );
    return rowCount;
  }

  /** Closes the connection that holds the lock, as a restart of Postgres does. */
  async function terminateHolder(): Promise<void> {
    await sql.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
       WHERE locktype = 'advisory' AND objid = $1 AND granted`,
      [LOCK_KEY],
    );
  }

  it('runs one of several concurrent tasks, on the same pool and on others', async () => {
    const other = new Database(databaseUrl());
    onTestFinished(() => other.close());
    const finished = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const holding = database.tryWithAdvisoryLock(LOCK_KEY, () => {
      started.resolve();
      return finished.promise;
    });
    await started.promise;
    const refused = vi.fn(async () => undefined);

    expect(await database.tryWithAdvisoryLock(LOCK_KEY, refused)).toBe(false);
    expect(await other.tryWithAdvisoryLock(LOCK_KEY, refused)).toBe(false);

    expect(refused).not.toHaveBeenCalled();
    expect(await countLocks()).toBe(1);
    // Another lock is free
    expect(await database.tryWithAdvisoryLock(LOCK_KEY + 1, async () => undefined)).toBe(true);
    finished.resolve();
    expect(await holding).toBe(true);
    expect(await countLocks()).toBe(0);
    expect(await other.tryWithAdvisoryLock(LOCK_KEY, async () => undefined)).toBe(true);
  });

  it('releases the lock and the connection when the task fails', async () => {
    // More times than the pool has connections
    for (let attempt = 0; attempt < 15; attempt++) {
      await expect(
        database.tryWithAdvisoryLock(LOCK_KEY, async () => {
          throw new Error('Task failed');
        }),
      ).rejects.toThrow('Task failed');
    }

    expect(await countLocks()).toBe(0);
    await database.ping();
  });

  it('survives the loss of the connection during the task', async () => {
    expect(
      await database.tryWithAdvisoryLock(LOCK_KEY, async () => {
        await terminateHolder();
        await expect.poll(countLocks).toBe(0);
      }),
    ).toBe(true);

    expect(await database.tryWithAdvisoryLock(LOCK_KEY, async () => undefined)).toBe(true);
  });

  it('reports an unreachable Postgres', async () => {
    const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');
    const task = vi.fn(async () => undefined);

    await expect(unreachable.tryWithAdvisoryLock(LOCK_KEY, task)).rejects.toThrow(
      DatabaseUnavailableError,
    );
    expect(task).not.toHaveBeenCalled();
  });
});

describe('withSavepoint', () => {
  beforeEach(async () => {
    await createProject(database, ProjectConfigSchema.parse({name: 'life'}));
  });

  /** Changes the instructions of the project, then fails if asked to. */
  async function write(tx: Transaction, instructions: string, fails = false): Promise<void> {
    await tx.orm.public.Project.where({name: 'life'}).updateAndCount({instructions});
    if (fails) {
      throw new Error('Task failed');
    }
  }

  async function readInstructions(): Promise<string | null> {
    const {rows} = await sql.query(`SELECT instructions FROM "Project" WHERE name = 'life'`);
    return rows[0]?.instructions;
  }

  it('returns the result, and undoes only a task that fails', async () => {
    const result = await database.run(client =>
      client.transaction(async tx => {
        await write(tx, 'before');
        await expect(
          withSavepoint(tx, () => write(tx, 'failed', /* fails= */ true)),
        ).rejects.toThrow('Task failed');
        return withSavepoint(tx, async () => 'result');
      }),
    );

    expect(result).toBe('result');
    expect(await readInstructions()).toBe('before');
  });

  it.each([false, true])('undoes all of a task around another, which fails: %j', async fails => {
    await database.run(client =>
      client.transaction(async tx => {
        await write(tx, 'before');
        const outer = withSavepoint(tx, async () => {
          await write(tx, 'outer');
          await withSavepoint(tx, () => write(tx, 'inner', fails)).catch(() => undefined);
          throw new Error('Outer task failed');
        });
        await expect(outer).rejects.toThrow('Outer task failed');
      }),
    );

    expect(await readInstructions()).toBe('before');
  });
});

it('does not report a missing table as an unreachable Postgres', async () => {
  // Every server has this database, which no migration ran on
  const url = new URL(databaseUrl());
  url.pathname = 'postgres';
  const unmigrated = new Database(url.href);
  onTestFinished(() => unmigrated.close());

  await expect(getOrCreateSettings(unmigrated)).rejects.toMatchObject({sqlState: '42P01'});
});

it('closes once', async () => {
  await database.ping();

  await Promise.all([database.close(), database.close()]);
});

it('reports an unreachable Postgres', async () => {
  const unreachable = new Database('postgres://sofa:sofa@localhost:1/sofa');

  await expect(unreachable.ping()).rejects.toThrow(DatabaseUnavailableError);
  await expect(getOrCreateSettings(unreachable)).rejects.toThrow(DatabaseUnavailableError);
});
