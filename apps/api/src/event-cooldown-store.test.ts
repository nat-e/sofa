import type {WorkspaceLinkInput} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {
  EVENT_COOLDOWN_MS,
  hasActiveCooldownTx,
  pruneExpiredCooldowns,
  recordCooldownsTx,
} from './event-cooldown-store.ts';
import {createProject} from './project-store.ts';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const ISSUE: WorkspaceLinkInput = {source: 'linear', externalId: 'INF-76'};
const ALERT: WorkspaceLinkInput = {source: 'sentry', externalId: '12'};
const PULL_REQUEST: WorkspaceLinkInput = {source: 'github', externalId: 'nat-e/app#1'};

let database: Database;
let sql: Client;
let projectId: string;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  ({id: projectId} = await createProject(database, projectConfig({name: 'life'})));
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

function later(milliseconds: number): Date {
  return new Date(NOW.getTime() + milliseconds);
}

function record(links: WorkspaceLinkInput[], now = NOW, id = projectId): Promise<void> {
  return database.run(client => client.transaction(tx => recordCooldownsTx(tx, id, links, now)));
}

function isActive(links: WorkspaceLinkInput[], now = NOW, id = projectId): Promise<boolean> {
  return database.run(client => client.transaction(tx => hasActiveCooldownTx(tx, id, links, now)));
}

/** Returns the stored cooldowns, in the order in which they were created. */
async function stored(): Promise<Array<{externalId: string; expiresAt: Date}>> {
  const {rows} = await sql.query(
    'SELECT "externalId", "expiresAt" FROM "EventCooldown" ORDER BY id',
  );
  return rows;
}

it('lasts for 7 days, for any of the things that an event is about', async () => {
  await record([ALERT]);

  expect(EVENT_COOLDOWN_MS).toBe(7 * 24 * 60 * 60_000);
  expect(await isActive([ISSUE, ALERT])).toBe(true);
  expect(await isActive([ALERT], later(EVENT_COOLDOWN_MS - 1))).toBe(true);
  expect(await isActive([ALERT], later(EVENT_COOLDOWN_MS))).toBe(false);
  expect(await isActive([ISSUE])).toBe(false);
  expect(await isActive([{...ALERT, source: 'custom'}])).toBe(false);
  expect(await isActive([])).toBe(false);
});

it('only counts for its project', async () => {
  const other = await createProject(database, projectConfig({name: 'media'}));
  await record([ALERT]);

  expect(await isActive([ALERT], NOW, other.id)).toBe(false);
  await sql.query('DELETE FROM "Project" WHERE id = $1', [projectId]);
  expect(await stored()).toEqual([]);
});

it('is stored once for each thing, in the same order whatever that of the links', async () => {
  await record([ALERT, ISSUE, PULL_REQUEST, {...ALERT}]);

  expect(await stored()).toEqual(
    [PULL_REQUEST, ISSUE, ALERT].map(({externalId}) => ({
      externalId,
      expiresAt: later(EVENT_COOLDOWN_MS),
    })),
  );
});

it('gets longer when it is stored again, but never shorter', async () => {
  await record([ALERT], later(1_000));
  await record([ALERT]);
  expect(await stored()).toEqual([
    {externalId: ALERT.externalId, expiresAt: later(EVENT_COOLDOWN_MS + 1_000)},
  ]);

  await record([ALERT], later(2_000));
  expect(await stored()).toMatchObject([{expiresAt: later(EVENT_COOLDOWN_MS + 2_000)}]);
});

it('never makes transactions with the same links wait for each other in a circle', async () => {
  const links = [PULL_REQUEST, ISSUE, ALERT];

  await Promise.all(
    Array.from({length: 20}, (_, index) => record(index % 2 === 0 ? links : links.toReversed())),
  );

  expect(await stored()).toHaveLength(3);
});

it('is deleted once it has ended', async () => {
  await record([ALERT]);
  await record([ISSUE], later(1));

  await pruneExpiredCooldowns(database, later(EVENT_COOLDOWN_MS));

  expect(await stored()).toMatchObject([{externalId: ISSUE.externalId}]);
});
