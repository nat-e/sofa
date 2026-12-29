import {API_VERSION_HEADER, MIN_CLI_VERSION} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {encryptionOptions, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {readSecrets, setSecret} from './project-secrets.ts';
import {createProject, deleteProject} from './project-store.ts';

const VALUE = 'made-up $(HOME)\n"value"\n';

let database: Database;
let sql: Client;
let app: Hono;
let projectId: string;
let logged: string;

beforeEach(async () => {
  logged = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logged += line;
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const manager = createTestManager(database, new FakeCluster());
  app = createPrivateApp({
    database,
    ...encryptionOptions(database),
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    version: 'dev',
  });
  ({id: projectId} = await createProject(database, projectConfig({name: 'life'})));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
  await sql.end();
  expect(logged).not.toContain('made-up');
});

/** Sends a request as the CLI, and expects that its answer never has a value. */
async function request(method: string, path: string, body?: unknown) {
  const response = await app.request(`/v1/projects/${path}`, {
    method,
    headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(text).not.toContain('made-up');
  return {status: response.status, body: JSON.parse(text)};
}

/** Returns the values of the secrets of the project, as its pods get them. */
function readValues(): Promise<Record<string, string>> {
  return readSecrets(database, encryptionOptions(database).encryptionKey, projectId);
}

it('stores secrets, replaces them, and lists them by name without their values', async () => {
  expect((await request('GET', 'life/secrets')).body).toEqual({secrets: []});

  const first = await request('PUT', 'life/secrets/TOKEN', {value: 'made-up before'});
  await request('PUT', 'life/secrets/API_KEY', {value: VALUE});
  await sql.query(`UPDATE "ProjectSecret" SET "updatedAt" = '2026-01-01T00:00:00Z'`);
  const second = await request('PUT', 'life/secrets/TOKEN', {value: VALUE});

  expect(first).toEqual({status: 200, body: {name: 'TOKEN', updatedAt: expect.any(String)}});
  expect(Date.parse(second.body.updatedAt)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'));
  expect(await request('GET', 'life/secrets')).toEqual({
    status: 200,
    body: {secrets: [{name: 'API_KEY', updatedAt: '2026-01-01T00:00:00.000Z'}, second.body]},
  });
  expect(await readValues()).toEqual({API_KEY: VALUE, TOKEN: VALUE});
  const {rows} = await sql.query('SELECT * FROM "ProjectSecret"');
  expect(JSON.stringify(rows)).not.toContain('made-up');
});

it('deletes a secret, and returns it once', async () => {
  const {body} = await request('PUT', 'life/secrets/TOKEN', {value: VALUE});
  await request('PUT', 'life/secrets/API_KEY', {value: VALUE});

  expect(await request('DELETE', 'life/secrets/TOKEN')).toEqual({status: 200, body});

  expect(await readValues()).toEqual({API_KEY: VALUE});
  expect(await request('DELETE', 'life/secrets/TOKEN')).toEqual({
    status: 404,
    body: {error: {code: 'NOT_FOUND', message: 'Project life has no secret TOKEN'}},
  });
});

it.each([
  ['GET', 'secrets', undefined],
  ['PUT', 'secrets/TOKEN', {value: VALUE}],
  ['DELETE', 'secrets/TOKEN', undefined],
])('answers %s of a missing project with 404', async (method, path, body) => {
  for (const name of ['work', 'foo%00bar']) {
    expect(await request(method, `${name}/${path}`, body)).toMatchObject({
      status: 404,
      body: {error: {code: 'NOT_FOUND', message: expect.stringMatching(/^Project .* not found$/)}},
    });
  }
});

it.each(['PUT', 'DELETE'])('refuses %s of an invalid name, without repeating it', async method => {
  for (const name of ['1A', 'made%2Dup', 'A%00', 'A%0A']) {
    expect(await request(method, `life/secrets/${name}`, {value: VALUE})).toMatchObject({
      status: 400,
      body: {error: {code: 'VALIDATION_ERROR', details: [{path: 'name'}]}},
    });
  }
  // The path of a request is logged
  logged = '';
});

it.each([
  [{value: ''}, 'value'],
  [{value: 'made-up\0'}, 'value'],
  [{value: ['made-up']}, 'value'],
  [{}, 'value'],
  ['made-up', ''],
])('refuses the body %j, without repeating it', async (body, path) => {
  expect(await request('PUT', 'life/secrets/TOKEN', body)).toMatchObject({
    status: 400,
    body: {error: {code: 'VALIDATION_ERROR', details: [{path}]}},
  });
  expect(await readValues()).toEqual({});
});

it('stores nothing for a project that is deleted meanwhile, and deletes what it had', async () => {
  const {encryptionKey} = encryptionOptions(database);
  await request('PUT', 'life/secrets/TOKEN', {value: VALUE});

  await deleteProject(database, 'life');

  expect(await setSecret(database, encryptionKey, projectId, 'TOKEN', VALUE)).toBeNull();
  expect(await readValues()).toEqual({});
});
