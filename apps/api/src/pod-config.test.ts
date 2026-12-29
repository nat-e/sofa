import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FakeMetorial} from '../test/fake-metorial.ts';
import {adaId, encryptionOptions, PROJECT, PUBLIC_KEY, projectConfig} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {createInternalApp} from './internal-app.ts';
import {createOutpost} from './outpost.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {issuePrepareToken, requestPrepare, type StartingPrepare} from './prepare-store.ts';
import {PrivateToolRegistry} from './private-tools.ts';
import {createProject} from './project-store.ts';
import {createWorkspace, fillSlots, issueToken} from './workspace-store.ts';

/** Text that a shell or Kubernetes could expand. */
const TRICKY = 'a "b" \'c\' `d` $(SOFA_WORKSPACE_TOKEN) $HOME $$ ; rm -rf / $';

const WATCH_CLUB = projectConfig({
  name: 'watch_club',
  setupCommand: './setup.sh',
  devCommand: 'pnpm dev',
  instructions: TRICKY,
  repos: PROJECT.repos,
  previews: [
    {name: 'web', port: 5173},
    {name: 'admin-api', port: 8080},
  ],
});
const REPOS = [
  {name: 'watch_club', url: 'https://github.com/nat-e/watch_club.git', defaultBranch: 'rust'},
  {name: 'docs', url: 'https://github.com/nat-e/docs.git', defaultBranch: 'main'},
];

let database: Database;
let sql: Client;
let app: Hono;

beforeEach(async () => {
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  app = createTestApp();
  await createProject(database, WATCH_CLUB);
});

afterEach(async () => {
  await database.close();
  await sql.end();
});

function createTestApp(options: Partial<Parameters<typeof createInternalApp>[0]> = {}): Hono {
  return createInternalApp({
    database,
    ...encryptionOptions(database),
    podCommands: new PodCommandCoordinator(),
    github: null,
    ...options,
  });
}

/** Creates a workspace that is `starting`, without a pod. Returns its ID and token. */
async function startWorkspace(name = 'fix-login'): Promise<{id: string; token: string}> {
  const user = await adaId(database);
  const workspace = await createWorkspace(database, {project: 'watch_club', name}, user);
  const id = workspace?.id ?? '';
  await fillSlots(database, async () => undefined);
  return {id, token: (await issueToken(database, {id, version: 2})) ?? ''};
}

/** Starts a prepare without a pod, and returns its token. */
async function startPrepare(): Promise<string> {
  const prepares: StartingPrepare[] = [];
  await requestPrepare(database, 'watch_club', {fresh: false});
  await fillSlots(
    database,
    async () => undefined,
    async (_transaction, prepare) => {
      prepares.push(prepare);
    },
  );
  const [prepare] = prepares;
  return (prepare && (await issuePrepareToken(database, prepare))) ?? '';
}

async function requestConfig(token: string, target = app) {
  const headers = {authorization: `Bearer ${token}`};
  const response = await target.request('/internal/config', {headers});
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body: await response.json(),
  };
}

describe('the config of a workspace', () => {
  it('has all that it starts with', async () => {
    const {id, token} = await startWorkspace();

    expect(await requestConfig(token)).toEqual({
      status: 200,
      cacheControl: 'no-store',
      body: {
        name: 'fix-login',
        repos: [
          {...REPOS[0], branch: 'sofa/fix-login'},
          {...REPOS[1], branch: 'main'},
        ],
        setupCommand: './setup.sh',
        devCommand: 'pnpm dev',
        instructions: TRICKY,
        settings: {git: {name: 'Ada', email: 'ada@example.com'}},
        environment: {
          SOFA_WORKSPACE_ID: id,
          SOFA_WORKSPACE_NAME: 'fix-login',
          SOFA_PROJECT_NAME: 'watch_club',
        },
        hasTools: false,
        gatewaySshPublicKey: null,
      },
    });
  });

  it('leaves out a repo that the project got since', async () => {
    const {token} = await startWorkspace();
    await sql.query('DELETE FROM "WorkspaceBranch" WHERE repo = $1', ['docs']);

    expect((await requestConfig(token)).body.repos).toEqual([
      {...REPOS[0], branch: 'sofa/fix-login'},
    ]);
  });

  it('has the URLs of its previews if there is a domain, and the key of the gateway', async () => {
    const {id, token} = await startWorkspace();
    const {rows} = await sql.query('SELECT "previewToken" FROM "Workspace" WHERE id = $1', [id]);
    const [{previewToken}] = rows;
    const options = {previewDomain: 'preview.example', gatewaySshPublicKey: PUBLIC_KEY};

    expect((await requestConfig(token, createTestApp(options))).body).toMatchObject({
      environment: {
        SOFA_PREVIEW_URL_WEB: `https://web-${previewToken}.preview.example`,
        SOFA_PREVIEW_URL_ADMIN_API: `https://admin-api-${previewToken}.preview.example`,
      },
      gatewaySshPublicKey: PUBLIC_KEY,
    });
  });

  it('says whether it has tools, but never their URL', async () => {
    const metorial = await FakeMetorial.start();
    const outpost = createOutpost(metorial.env, new PrivateToolRegistry());
    const withOutpost = createTestApp({outpost});
    const {token} = await startWorkspace();
    try {
      expect((await requestConfig(token, withOutpost)).body.hasTools).toBe(false);

      await sql.query('UPDATE "Project" SET "toolsUrl" = $1', ['https://metorial.example/magic']);

      const {body} = await requestConfig(token, withOutpost);
      expect(body.hasTools).toBe(true);
      expect(JSON.stringify(body)).not.toContain('metorial');
      expect((await requestConfig(token)).body.hasTools).toBe(false);
    } finally {
      await outpost?.close();
      metorial.close();
    }
  });

  it.each([
    ['starting', 200],
    ['running', 200],
    ['sleeping', 401],
    ['asleep', 401],
    ['failed', 401],
    ['archived', 401],
  ])('is given to one that is %s: %i', async (state, status) => {
    const {token} = await startWorkspace();
    await sql.query('UPDATE "Workspace" SET state = $1', [state]);

    expect((await requestConfig(token)).status).toBe(status);
  });

  it('is not given to the token of an earlier attempt', async () => {
    const {id, token} = await startWorkspace();
    const next = (await issueToken(database, {id, version: 2})) ?? '';

    expect((await requestConfig(token)).status).toBe(401);
    expect((await requestConfig(next)).status).toBe(200);
  });
});

describe('the config of a prepare', () => {
  it('has only what a copy is made with', async () => {
    expect(await requestConfig(await startPrepare())).toEqual({
      status: 200,
      cacheControl: 'no-store',
      body: {repos: REPOS, setupCommand: './setup.sh', devTools: [], environment: {}},
    });
  });

  it('is no longer given once it has ended', async () => {
    const token = await startPrepare();
    await sql.query('UPDATE "Project" SET "preparingRunId" = NULL, "prepareTokenHash" = NULL');

    expect((await requestConfig(token)).status).toBe(401);
  });
});

it('gives no config without a token, or with an unknown one', async () => {
  expect((await app.request('/internal/config')).status).toBe(401);
  expect((await requestConfig('unknown')).status).toBe(401);
});
