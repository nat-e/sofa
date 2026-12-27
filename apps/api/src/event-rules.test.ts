import {
  API_VERSION_HEADER,
  type EventRule,
  EventRuleListResponseSchema,
  EventRuleSchema,
  InboxResponseSchema,
  MIN_CLI_VERSION,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {NO_LISTENERS, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {createPrivateApp} from './private-app.ts';
import {createProject} from './project-store.ts';
import type {TriggerPausedEvent} from './trigger-failures.ts';
import {
  completeAutonomousWorkspace,
  createWorkspace,
  markWorkspaceFailed,
} from './workspace-store.ts';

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
    workspaces: manager,
    schedules: manager.schedules,
    events: manager.events,
    podCommands: new PodCommandCoordinator(),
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
    headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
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
      failuresInARow: 0,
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
    await sql.query('UPDATE "EventRule" SET "failuresInARow" = 2');

    for (let count = 0; count < 2; count++) {
      expect(await requestRule('POST', `/${id}/pause`, 200)).toMatchObject({
        paused: true,
        failuresInARow: 2,
      });
    }
    for (let count = 0; count < 2; count++) {
      expect(await requestRule('POST', `/${id}/resume`, 200)).toMatchObject({
        paused: false,
        failuresInARow: 0,
      });
    }
  });

  it('delete a rule, but not its workspaces', async () => {
    const rule = await create();
    const workspace = await createWorkspace(database, {project: 'life', name: 'triage'});
    await sql.query('UPDATE "Workspace" SET "eventRuleId" = $1', [rule.id]);
    const read = async () => (await request('GET', `workspaces/${workspace?.id}`)).json();
    expect(await read()).toMatchObject({eventRuleId: rule.id});

    expect(await requestRule('DELETE', `/${rule.id}`, 200)).toEqual(rule);

    expect(await list()).toEqual([]);
    expect(await read()).toMatchObject({eventRuleId: null});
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

describe('the failures of the workspaces of a rule', () => {
  let pauses: TriggerPausedEvent[];
  let ruleId: string;

  beforeEach(async () => {
    pauses = [];
    ({id: ruleId} = await create({label: 'Bug'}));
  });

  /** Creates a workspace of the rule that runs, and returns its ID. */
  async function start(): Promise<string> {
    const workspace = await createWorkspace(database, {project: 'life'});
    const id = workspace?.id ?? '';
    await sql.query(
      `UPDATE "Workspace" SET kind = 'triage', state = 'running', "tokenHash" = id::text,
         "eventRuleId" = $2
       WHERE id = $1`,
      [id, ruleId],
    );
    return id;
  }

  async function fail(id: string): Promise<boolean> {
    return markWorkspaceFailed(database, {id, version: 1, state: 'running'}, 'Secret reason', {
      ...NO_LISTENERS,
      onTriggerPaused(event) {
        pauses.push(event);
        throw new Error('No network');
      },
    });
  }

  it('pause the rule once, with the third in a row', async () => {
    for (const failuresInARow of [1, 2]) {
      expect(await fail(await start())).toBe(true);
      expect(await list()).toMatchObject([{paused: false, failuresInARow}]);
    }
    expect(pauses).toEqual([]);

    expect(await fail(await start())).toBe(true);

    expect(await list()).toMatchObject([{paused: true, failuresInARow: 3}]);
    const pause: TriggerPausedEvent = {
      kind: 'event_rule',
      triggerId: ruleId,
      triggerName: 'Bug',
      projectName: 'life',
      failuresInARow: 3,
      lastFailureReason: 'Secret reason',
      occurredAt: expect.any(Date),
    };
    expect(pauses).toEqual([pause]);
    await fail(await start());
    expect(pauses).toHaveLength(1);
  });

  it('count all that fail at the same time', async () => {
    const ids = [await start(), await start(), await start()];

    await Promise.all(ids.flatMap(id => [fail(id), fail(id)]));

    expect(await list()).toMatchObject([{paused: true, failuresInARow: 3}]);
    expect(pauses).toHaveLength(1);
  });

  it('are forgotten once one succeeds', async () => {
    await fail(await start());
    const id = await start();

    await completeAutonomousWorkspace(database, {id, tokenHash: id});

    expect(await list()).toMatchObject([{paused: false, failuresInARow: 0}]);
  });

  it('show the rule in the inbox until the user resumes it', async () => {
    const readInbox = async () => {
      const {items} = InboxResponseSchema.parse(await (await request('GET', 'inbox')).json());
      return items.filter(({kind}) => kind === 'rule_paused');
    };
    // The user knows about this one
    const {id: unlabeledId} = await create();
    await requestRule('POST', `/${unlabeledId}/pause`, 200);
    expect(await readInbox()).toEqual([]);

    await sql.query('UPDATE "EventRule" SET paused = true, "failuresInARow" = 3');

    const rules = await list();
    const item = {
      kind: 'rule_paused',
      project: 'life',
      workspaceKind: null,
      detail: '3 failures in a row',
    };
    expect((await readInbox()).toSorted((a, b) => (a.name < b.name ? -1 : 1))).toEqual([
      {...item, id: ruleId, name: 'Bug', since: rules[0]?.updatedAt},
      {...item, id: unlabeledId, name: 'linear/issue.created', since: rules[1]?.updatedAt},
    ]);
    await requestRule('POST', `/${ruleId}/resume`, 200);
    await requestRule('POST', `/${unlabeledId}/resume`, 200);
    expect(await readInbox()).toEqual([]);
  });
});
