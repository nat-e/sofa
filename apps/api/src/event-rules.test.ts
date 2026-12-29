import {
  API_VERSION_HEADER,
  type EventRule,
  EventRuleListResponseSchema,
  EventRuleSchema,
  MIN_CLI_VERSION,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {encryptionOptions, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';

const RULE = {project: 'life', source: 'linear', eventType: 'issue.created', prompt: 'Look'};
const UNKNOWN_ID = '0197f3a0-0000-7000-8000-00000000000f';

let database: Database;
let sql: Client;
let app: Hono;

beforeEach(async () => {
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
  await createProject(database, projectConfig({name: 'life'}));
  await createProject(database, projectConfig({name: 'media'}));
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

/** Sends a request as the CLI. */
async function request(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(`/v1/${path}`, {
    method,
    headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
    body: JSON.stringify(body),
  });
}

/** Sends a request that answers with a rule. */
async function requestRule(
  method: string,
  path: string,
  status: number,
  body?: unknown,
): Promise<EventRule> {
  const response = await request(method, `event-rules${path}`, body);
  expect(response.status).toBe(status);
  return EventRuleSchema.parse(await response.json());
}

function create(fields: object = {}): Promise<EventRule> {
  return requestRule('POST', '', 201, {...RULE, ...fields});
}

async function list(query = ''): Promise<EventRule[]> {
  const response = await request('GET', `event-rules${query}`);
  expect(response.status).toBe(200);
  return EventRuleListResponseSchema.parse(await response.json()).eventRules;
}

describe('the routes of event rules', () => {
  it('create a rule, and return it', async () => {
    const response = await request('POST', 'event-rules', {...RULE, label: 'Bug'});

    expect(response.status).toBe(201);
    const rule = EventRuleSchema.parse(await response.json());
    expect(rule).toEqual({
      ...RULE,
      id: expect.any(String),
      label: 'Bug',
      paused: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(response.headers.get('location')).toBe(`/v1/event-rules/${rule.id}`);
    expect(await requestRule('GET', `/${rule.id}`, 200)).toEqual(rule);
  });

  it('list the rules in order, or those of a project', async () => {
    const media = await create({project: 'media'});
    const unlabeled = await create();
    const chore = await create({label: 'chore'});
    const github = await create({source: 'github', eventType: 'pull_request.opened'});

    expect(await list()).toEqual([github, chore, unlabeled, media]);
    expect(await list('?project=media')).toEqual([media]);
    expect(await list('?project=missing')).toEqual([]);
    expect((await request('GET', 'event-rules?project=A%00')).status).toBe(400);
  });

  it('refuse a rule that the project already has, whatever the case of its label', async () => {
    await create({label: 'Bug'});
    await create();
    const chore = await create({label: 'chore'});

    const refused = {error: {code: 'EVENT_RULE_ALREADY_EXISTS'}};
    for (const label of ['bug', 'BUG', null]) {
      const created = await request('POST', 'event-rules', {...RULE, label});
      expect(created.status).toBe(409);
      expect(await created.json()).toMatchObject(refused);
      const changed = await request('PUT', `event-rules/${chore.id}`, {label});
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject(refused);
    }
  });

  it('change only the given fields of a rule', async () => {
    const rule = await create({label: 'Bug'});

    const changed = await requestRule('PUT', `/${rule.id}`, 200, {prompt: 'Else'});
    expect(changed).toEqual({...rule, prompt: 'Else', updatedAt: expect.any(String)});
    expect((await requestRule('PUT', `/${rule.id}`, 200, {label: null})).label).toBeNull();
  });

  it('pause and resume a rule, any number of times', async () => {
    const {id} = await create();

    for (let count = 0; count < 2; count++) {
      expect(await requestRule('POST', `/${id}/pause`, 200)).toMatchObject({paused: true});
    }
    for (let count = 0; count < 2; count++) {
      expect(await requestRule('POST', `/${id}/resume`, 200)).toMatchObject({paused: false});
    }
  });

  it('delete a rule', async () => {
    const rule = await create();

    expect(await requestRule('DELETE', `/${rule.id}`, 200)).toEqual(rule);

    expect(await list()).toEqual([]);
  });

  it.each([UNKNOWN_ID, 'issue.created'])('answer with 404 for the rule %s', async id => {
    for (const [method, path, body] of [
      ['GET', id],
      ['PUT', id, {prompt: 'Else'}],
      ['DELETE', id],
      ['POST', `${id}/pause`],
      ['POST', `${id}/resume`],
    ] as const) {
      const response = await request(method, `event-rules/${path}`, body);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({error: {code: 'NOT_FOUND'}});
    }
  });

  it('answer with 404 for a missing project, and with 400 for invalid fields', async () => {
    expect((await request('POST', 'event-rules', {...RULE, project: 'missing'})).status).toBe(404);
    expect((await request('POST', 'event-rules', {...RULE, source: 'gitlab'})).status).toBe(400);
    const {id} = await create();
    expect((await request('PUT', `event-rules/${id}`, {})).status).toBe(400);
  });
});
