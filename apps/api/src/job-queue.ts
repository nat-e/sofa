import {PgBoss} from 'pg-boss';
import {log} from './log.ts';

/** The time running jobs get to finish: less than the 30 seconds Kubernetes gives the API to stop. */
const STOP_TIMEOUT_MS = 20_000;

/** The options of the workers of every queue. */
export const WORK_OPTIONS = {pollingIntervalSeconds: 0.5};

/** Returns the queues of the API's jobs, in the database at this URL. No job runs until they start. */
export function createJobQueue(databaseUrl: string): PgBoss {
  const boss = new PgBoss({connectionString: databaseUrl, schema: 'pgboss', max: 4});
  // Without a listener, a lost connection would crash Node
  boss.on('error', error => {
    log.error('Job queue failed', {error});
  });
  boss.on('warning', warning => {
    log.warn('Job queue', {warning});
  });
  return boss;
}

/** Connects once Postgres answers, however long that takes. Rejects if the queues stop first. */
export async function startJobQueue(boss: PgBoss): Promise<void> {
  await boss.start({attempts: Number.MAX_SAFE_INTEGER});
}

/** Waits for the running jobs, then disconnects. */
export async function stopJobQueue(boss: PgBoss): Promise<void> {
  await boss.stop({timeout: STOP_TIMEOUT_MS});
}
