import assert from 'node:assert/strict';
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import {createHmac, generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import {type IncomingMessage, request as sendRequest} from 'node:http';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {API_VERSION_HEADER, MIN_CLI_VERSION, type WorkspaceReport} from '@sofa/contract';
import {Client} from 'pg';
import {afterEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {FakeMcpServer} from '../test/fake-mcp-server.ts';
import {FakeSimlock} from '../test/fake-simlock.ts';
import {adaId, projectConfig, USER_HEADERS} from '../test/fixtures.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {encrypt} from './encryption.ts';
import {createEventRule} from './event-rule-store.ts';
import {requestPrepare} from './prepare-store.ts';
import {createProject} from './project-store.ts';
import type {LoginSecrets} from './user-logins.ts';
import {createWorkspace, fillSlots, findWorkspace, issueToken} from './workspace-store.ts';

/** The key of the API. */
const ENCRYPTION_KEY = 'ab'.repeat(32);

/** The part of a login to Metorial that a refresh needs. */
const METORIAL_SERVICE_DATA = {
  resource: 'https://metorial.example/mcp',
  server: {issuer: 'https://metorial.example', token_endpoint: 'https://metorial.example/token'},
  client: {client_id: 'client-1', token_endpoint_auth_method: 'none'},
};

/** A module that makes every request of the API fail with a refusal of OAuth. */
const REFUSING_FETCH = `data:text/javascript,${encodeURIComponent(
  "globalThis.fetch = async () => Response.json({error: 'invalid_grant'}, {status: 400});",
)}`;

type Listener = 'public' | 'private' | 'internal';

interface Api {
  process: ChildProcess;
  /** Requests a path of a listener, as the current CLI unless `cliVersion` says otherwise. */
  get(listener: Listener, path: string, cliVersion?: string | null): Promise<Response>;
  /** Asks for a command, as the pod with this token. */
  pollCommands(token: string): Promise<Response>;
  /** Waits for other tokens than those with this `ETag`, as the pod with this token. */
  pollProviderTokens(token: string, etag?: string): Promise<Response>;
  /** Sends a request to the project's Metorial, as the pod with this token. */
  requestMetorial(token: string, init?: RequestInit): Promise<Response>;
  /** Asks for a Git credential, as the pod with this token. */
  requestGitCredential(token: string): Promise<Response>;
  /** Reports a state of Pi, as the pod with this token. */
  report(token: string, report: WorkspaceReport): Promise<Response>;
  /** The lines logged since it listens. */
  logs: string[];
}

let api: Api | undefined;

/** Returns the listener and port of a "Listening" log line, or undefined for another line. */
function parseListening(line: string): {listener: string; port: number} | undefined {
  const entry: unknown = JSON.parse(line);
  if (
    typeof entry === 'object' &&
    entry !== null &&
    'message' in entry &&
    entry.message === 'Listening' &&
    'listener' in entry &&
    typeof entry.listener === 'string' &&
    'port' in entry &&
    typeof entry.port === 'number'
  ) {
    return {listener: entry.listener, port: entry.port};
  }
  return undefined;
}

/** Starts the API as a deploy does, on free ports, and waits until it listens on all three. */
async function startApi(env: NodeJS.ProcessEnv = {}): Promise<Api> {
  const child = spawn(process.execPath, ['src/main.ts'], {
    env: {
      ...process.env,
      SOFA_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
      PUBLIC_PORT: '0',
      PRIVATE_PORT: '0',
      INTERNAL_PORT: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const ports = new Map<string, number>();
  const lines = createInterface({input: child.stdout});
  for await (const line of lines) {
    const listening = parseListening(line);
    if (listening) {
      ports.set(listening.listener, listening.port);
    }
    if (ports.size === 3) {
      break;
    }
  }
  const logs: string[] = [];
  createInterface({input: child.stdout}).on('line', line => {
    logs.push(line);
  });

  return {
    process: child,
    get(listener, path, cliVersion = MIN_CLI_VERSION) {
      const port = ports.get(listener);
      assert(port !== undefined, `The ${listener} listener did not start`);
      const headers = new Headers();
      if (cliVersion !== null) {
        headers.set(API_VERSION_HEADER, cliVersion);
      }
      return fetch(`http://localhost:${port}${path}`, {headers});
    },
    pollCommands(token) {
      const url = `http://localhost:${ports.get('internal')}/internal/commands`;
      return fetch(url, {headers: {authorization: `Bearer ${token}`}});
    },
    pollProviderTokens(token, etag = '') {
      const url = `http://localhost:${ports.get('internal')}/internal/provider-tokens?wait=1`;
      return fetch(url, {headers: {'authorization': `Bearer ${token}`, 'if-none-match': etag}});
    },
    requestMetorial(token, init) {
      const url = `http://localhost:${ports.get('internal')}/internal/mcp`;
      return fetch(url, {...init, headers: {authorization: `Bearer ${token}`}});
    },
    requestGitCredential(token) {
      return fetch(`http://localhost:${ports.get('internal')}/internal/git-credential`, {
        method: 'POST',
        headers: {authorization: `Bearer ${token}`},
        body: JSON.stringify({host: 'github.com'}),
      });
    },
    report(token, report) {
      return fetch(`http://localhost:${ports.get('internal')}/internal/report`, {
        method: 'POST',
        headers: {authorization: `Bearer ${token}`},
        body: JSON.stringify(report),
      });
    },
    logs,
  };
}

/** Creates a workspace that waits for its pod, and returns the token of that pod. */
async function createStartingWorkspace(): Promise<string> {
  const database = new Database(databaseUrl());
  try {
    await createProject(database, projectConfig({name: 'life'}));
    const workspace = await createWorkspace(database, {project: 'life'}, await adaId(database));
    let token: string | null = null;
    await fillSlots(database, async () => undefined);
    if (workspace) {
      token = await issueToken(database, {id: workspace.id, version: 2});
    }
    if (token === null) {
      throw new Error('The workspace did not start');
    }
    return token;
  } finally {
    await database.close();
  }
}

/** Stores a login to `openai` whose access token has expired. */
async function createExpiredLogin(): Promise<void> {
  const credential = {access: 'secret-access', refresh: 'secret-refresh', clientId: 'app_1'};
  const key = Buffer.from(ENCRYPTION_KEY, 'hex');
  const sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  try {
    await sql.query(
      `INSERT INTO "ProviderToken" (provider, "encryptedBlob", "expiresAt", revision, "updatedAt")
       VALUES ('openai', $1, now(), gen_random_uuid(), now())`,
      [encrypt(key, 'provider-token:v1:openai', credential)],
    );
  } finally {
    await sql.end();
  }
}

/**
 * Creates a workspace of a user with a login to GitHub or to the Metorial at a URL, which expires at
 * this time.
 * Returns the token of the workspace.
 */
async function createWorkspaceOfSignedInUser(service: string, expiresAt: Date): Promise<string> {
  const database = new Database(databaseUrl());
  const sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  try {
    const id = await adaId(database);
    const secrets: LoginSecrets = {
      accessToken: 'secret-access',
      refreshToken: 'secret-refresh',
      expiresAt: expiresAt.toISOString(),
      serviceData: METORIAL_SERVICE_DATA,
    };
    const key = Buffer.from(ENCRYPTION_KEY, 'hex');
    await sql.query(
      `INSERT INTO "UserLogin"
         ("userId", service, "accountId", "accountName", "encryptedSecrets", "updatedAt")
       VALUES ($1, $2, '42', 'ada-l', $3, now())`,
      [id, service, encrypt(key, `user-login:v1:${id}:${service}`, secrets)],
    );
    const repos = [{name: 'app', url: 'https://github.com/nat-e/app.git'}];
    await createProject(database, projectConfig({name: 'life', repos}));
    if (service !== 'github') {
      await sql.query('UPDATE "Project" SET "metorialUrl" = $1', [service]);
    }
    const workspace = await createWorkspace(database, {project: 'life'}, id);
    await fillSlots(database, async () => undefined);
    return (await issueToken(database, {id: workspace?.id ?? '', version: 2})) ?? '';
  } finally {
    await sql.end();
    await database.close();
  }
}

/** Requests a prepare of a project, whose pod cannot start as the tests have no Kubernetes. */
async function requestFailingPrepare(): Promise<void> {
  const database = new Database(databaseUrl());
  try {
    await createProject(database, projectConfig({name: 'life', setupCommand: 'make'}));
    await requestPrepare(database, 'life', {fresh: false});
  } finally {
    await database.close();
  }
}

/** Makes the job that starts a prepare give up at its next attempt, which comes now. */
async function endPrepareRetries(): Promise<void> {
  const sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  try {
    await sql.query(
      `UPDATE pgboss.job SET retry_limit = 0, start_after = now()
       WHERE name = 'project.prepare-start' AND state = 'retry'`,
    );
  } finally {
    await sql.end();
  }
}

/** Returns the alerts that the API logged, as it has no topic to send them to. */
function loggedAlerts(): unknown[] {
  const lines = api?.logs.filter(line => line.includes('"message":"Alert"')) ?? [];
  return lines.map(line => JSON.parse(line));
}

afterEach(() => {
  api?.process.kill('SIGKILL');
  api = undefined;
});

describe('with Postgres', () => {
  it('serves the status and probes on the private listener', async () => {
    api = await startApi({SOFA_VERSION: 'sha-1234567'});

    const status = await api.get('private', '/v1/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      version: 'sha-1234567',
      minCliVersion: MIN_CLI_VERSION,
      database: 'ok',
    });

    const health = await api.get('private', '/healthz', /* cliVersion= */ null);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ok: true});

    // Once the jobs have started
    await expect
      .poll(async () => (await api?.get('private', '/readyz', /* cliVersion= */ null))?.json())
      .toEqual({ok: true, database: 'ok'});
  });

  it('returns the phones of an earlier process, and says whether the Mac is there', async () => {
    const simlock = await FakeSimlock.start();
    onTestFinished(() => {
      simlock.close();
    });
    simlock.devices = [
      {physical: true, state: 'absent', spec: {physical: true, platform: 'android'}},
    ];
    simlock.leases.set('mac-1.lse_1', '0197f3a0-0000-7000-8000-000000000001');

    api = await startApi(simlock.env);

    const status = await api.get('private', '/v1/status');
    expect(await status.json()).toMatchObject({
      mac: {state: 'connected', realAndroid: 'unplugged'},
    });
    await vi.waitFor(
      () => {
        expect(simlock.leases.size).toBe(0);
      },
      {timeout: 15_000},
    );
    api.process.kill('SIGTERM');
    expect(await once(api.process, 'exit')).toEqual([0, null]);
    expect(api.logs.join('')).not.toContain('slk_');
  });

  it('asks missing, malformed and outdated CLI versions to upgrade', async () => {
    api = await startApi();

    for (const cliVersion of [null, 'latest', `${MIN_CLI_VERSION}-beta.1`, '0.3.0']) {
      const response = await api.get('private', '/v1/status', cliVersion);
      expect(response.status).toBe(426);
      expect(await response.json()).toEqual({
        error: {
          code: 'CLI_UPGRADE_REQUIRED',
          message: `sofa CLI >= ${MIN_CLI_VERSION} required`,
          minVersion: MIN_CLI_VERSION,
        },
      });
    }
  });

  it('serves nothing on the public and internal listeners', async () => {
    api = await startApi();

    for (const listener of ['public', 'internal'] as const) {
      for (const path of [
        '/',
        '/healthz',
        '/readyz',
        '/v1/status',
        '/v1/projects',
        '/v1/schedules',
        '/v1/inbox',
        '/v1/events',
        '/v1/event-rules',
        '/webhooks/metorial',
        '/v1/providers',
        '/v1/providers/openai',
        '/v1/logins',
        '/login/github',
        '/login/metorial/life',
        '/login/callback/github',
        '/login/done',
        '/v1/projects/life/secrets',
        '/v1/projects/life/pause',
        '/v1/projects/life/resume',
      ]) {
        const response = await api.get(listener, path);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({error: {code: 'NOT_FOUND', message: 'Not found'}});
      }
    }
  });

  it('alerts the user to a workspace that waits, without its question', async () => {
    api = await startApi();
    const token = await createStartingWorkspace();

    await api.report(token, {ready: true, agentState: 'waiting', waitingFor: 'Which year?'});
    await api.report(token, {agentState: 'waiting', waitingFor: 'Which month?'});

    await expect.poll(loggedAlerts).toEqual([
      {
        time: expect.any(String),
        level: 'info',
        message: 'Alert',
        kind: 'workspace_waiting',
        subject: 'life (life)',
      },
    ]);
  });

  it('starts a workspace for an event that matches a rule', async () => {
    const database = new Database(databaseUrl());
    try {
      await createProject(database, projectConfig({name: 'life'}));
      await createEventRule(
        database,
        {
          project: 'life',
          source: 'custom',
          eventType: 'backup.failed',
          label: null,
          prompt: 'Look',
        },
        await adaId(database),
      );
    } finally {
      await database.close();
    }
    api = await startApi();
    const {origin} = new URL((await api.get('private', '/v1/status')).url);

    const response = await fetch(`${origin}/v1/events`, {
      method: 'POST',
      headers: {...USER_HEADERS, [API_VERSION_HEADER]: MIN_CLI_VERSION},
      body: JSON.stringify({source: 'custom', eventType: 'backup.failed', title: 'Disk full'}),
    });

    expect(await response.json()).toMatchObject({outcome: 'started_workspace'});
  });

  it('takes the webhooks of Metorial on their own host, next to previews', async () => {
    api = await startApi({
      SOFA_PREVIEW_DOMAIN: 'preview.example',
      SOFA_WEBHOOK_HOST: 'sofa.preview.example',
      SOFA_METORIAL_WEBHOOK_SECRET: 'secret',
    });
    const {hostname, port} = new URL((await api.get('public', '/')).url);
    const body = '{"type":"ping"}';
    const time = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'secret').update(`${time}.${body}`).digest('hex');
    const send = async (host: string, signatures: string) => {
      const headers = {host, 'metorial-signature': signatures};
      const path = '/webhooks/metorial';
      const request = sendRequest({hostname, port, method: 'POST', path, headers}).end(body);
      const [response]: IncomingMessage[] = await once(request, 'response');
      response?.resume();
      return response?.statusCode;
    };

    expect(await send('sofa.preview.example', `t=${time},v1=${signature}`)).toBe(200);
    expect(await send('sofa.preview.example', '')).toBe(401);
    expect(await send('preview.example', `t=${time},v1=${signature}`)).toBe(404);
  });

  it('alerts the user to a prepare that fails, without its error', async () => {
    await requestFailingPrepare();
    api = await startApi();

    await expect
      .poll(async () => {
        await endPrepareRetries();
        return loggedAlerts();
      })
      .toEqual([
        {
          time: expect.any(String),
          level: 'info',
          message: 'Alert',
          kind: 'prepare_failed',
          subject: 'life',
        },
      ]);
  });

  it('alerts the user to a provider that refuses its login, without a token', async () => {
    await createExpiredLogin();
    api = await startApi({NODE_OPTIONS: `--import=${REFUSING_FETCH}`});

    await expect.poll(loggedAlerts).toEqual([
      {
        time: expect.any(String),
        level: 'info',
        message: 'Alert',
        kind: 'provider_login',
        subject: 'openai',
      },
    ]);
    expect(api.logs.join('')).not.toContain('secret');
  });

  it('alerts the user to a login that GitHub refuses, without its account or a token', async () => {
    const token = await createWorkspaceOfSignedInUser('github', new Date());
    api = await startApi({
      ...gitHubAppEnv(),
      NODE_OPTIONS: `--import=${REFUSING_FETCH}`,
    });

    await api.requestGitCredential(token);

    await expect.poll(loggedAlerts).toMatchObject([{kind: 'provider_login', subject: 'github'}]);
    expect(api.logs.join('')).not.toMatch(/secret|ada-l/);
  });

  it('alerts the user to a login that Metorial refuses, with the project instead of its URL', async () => {
    const token = await createWorkspaceOfSignedInUser('https://metorial.example/mcp', new Date());
    api = await startApi({NODE_OPTIONS: `--import=${REFUSING_FETCH}`});

    const answer = await api.requestMetorial(token);

    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain('/login/metorial/life');
    await expect
      .poll(loggedAlerts)
      .toMatchObject([{kind: 'provider_login', subject: 'metorial life'}]);
    expect(api.logs.join('')).not.toMatch(/secret|ada-l|metorial\.example/);
  });

  it('starts a workspace once its user has signed in to Metorial, and alerts them before', async () => {
    const server = await FakeMcpServer.start();
    const database = new Database(databaseUrl());
    const sql = new Client({connectionString: databaseUrl()});
    await sql.connect();
    onTestFinished(async () => {
      server.close();
      await sql.end();
      await database.close();
    });
    await createProject(database, projectConfig({name: 'life'}));
    await sql.query('UPDATE "Project" SET "metorialUrl" = $1', [`${server.origin}/connect/life`]);
    await createWorkspace(database, {project: 'life'}, await adaId(database));
    const stateOf = async () => (await findWorkspace(database, 'life'))?.state;
    api = await startApi();
    await expect
      .poll(loggedAlerts)
      .toMatchObject([{kind: 'provider_login', subject: 'metorial life'}]);
    expect(await stateOf()).toBe('queued');

    const {origin} = new URL((await api.get('private', '/v1/status')).url);
    const open = (path: string) =>
      fetch(`${origin}${path}`, {headers: USER_HEADERS, redirect: 'manual'});
    const page = await open('/login/metorial/life');
    const callback = server.approve(page.headers.get('location') ?? '');
    await open(callback.pathname + callback.search);

    await expect.poll(stateOf).not.toBe('queued');
    expect(loggedAlerts()).toHaveLength(1);
    expect(api.logs.join('')).not.toMatch(/secret|connect/);
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('exits cleanly on %s', async signal => {
    api = await startApi();
    await api.get('private', '/v1/status');

    api.process.kill(signal);

    expect(await once(api.process, 'exit')).toEqual([0, null]);
  });

  it('exits at once although a pod waits for a command', async () => {
    api = await startApi();
    const waiting = api.pollCommands(await createStartingWorkspace());
    expect(await Promise.race([waiting, sleep(500)])).toBeUndefined();

    const startedAt = performance.now();
    api.process.kill('SIGTERM');

    const response = await waiting;
    expect(response.status).toBe(204);
    expect(response.headers.get('connection')).toBe('close');
    expect(await once(api.process, 'exit')).toEqual([0, null]);
    // Less than the request would have stayed open
    expect(performance.now() - startedAt).toBeLessThan(15_000);
  });

  it('exits at once although the Mac, which has no version of the CLI, waits for a build', async () => {
    api = await startApi();
    const waiting = api.get('private', '/mac/next?cpu=arm64&wait=25', /* cliVersion= */ null);
    expect(await Promise.race([waiting, sleep(500)])).toBeUndefined();

    const startedAt = performance.now();
    api.process.kill('SIGTERM');

    const response = await waiting;
    expect(response.status).toBe(204);
    expect(response.headers.get('connection')).toBe('close');
    expect(await once(api.process, 'exit')).toEqual([0, null]);
    expect(performance.now() - startedAt).toBeLessThan(15_000);
  });

  it('exits at once although a pod waits for provider tokens', async () => {
    api = await startApi();
    const token = await createStartingWorkspace();
    const etag = (await api.pollProviderTokens(token)).headers.get('etag') ?? '';
    const waiting = api.pollProviderTokens(token, etag);
    expect(await Promise.race([waiting, sleep(500)])).toBeUndefined();

    const startedAt = performance.now();
    api.process.kill('SIGTERM');

    const response = await waiting;
    expect(response.status).toBe(304);
    expect(response.headers.get('connection')).toBe('close');
    expect(await once(api.process, 'exit')).toEqual([0, null]);
    expect(performance.now() - startedAt).toBeLessThan(15_000);
    expect(api.logs.join('')).not.toContain(ENCRYPTION_KEY);
  });

  it('exits at once although pods use Metorial', async () => {
    const server = await FakeMcpServer.start();
    onTestFinished(() => {
      server.close();
    });
    server.accessTokens.add('secret-access');
    server.answer = response => {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.write('data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n');
    };
    const inAnHour = new Date(Date.now() + 60 * 60_000);
    const token = await createWorkspaceOfSignedInUser(`${server.origin}/connect/life`, inAnHour);
    api = await startApi();
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a"}}';
    const streams = await Promise.all([
      api.requestMetorial(token),
      api.requestMetorial(token, {method: 'POST', body}),
    ]);
    expect(streams.map(({status}) => status)).toEqual([200, 200]);

    const startedAt = performance.now();
    api.process.kill('SIGTERM');

    await Promise.allSettled(streams.map(stream => stream.text()));
    expect(await once(api.process, 'exit')).toEqual([0, null]);
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(api.logs.join('')).not.toContain(token);
    expect(api.logs.join('')).not.toMatch(/secret|connect/);
  });

  it('exits cleanly when both signals arrive', async () => {
    api = await startApi();
    await api.get('private', '/v1/status');

    api.process.kill('SIGTERM');
    api.process.kill('SIGINT');

    expect(await once(api.process, 'exit')).toEqual([0, null]);
  });
});

it('stays up without Postgres, and reports it', async () => {
  api = await startApi({DATABASE_URL: 'postgres://sofa:sofa@localhost:1/sofa'});

  const status = await api.get('private', '/v1/status');
  expect(status.status).toBe(503);
  expect(await status.json()).toEqual({
    error: {code: 'DATABASE_UNAVAILABLE', message: 'The database is unavailable'},
  });

  const readiness = await api.get('private', '/readyz');
  expect(readiness.status).toBe(503);
  expect(await readiness.json()).toEqual({ok: false, database: 'error'});

  expect((await api.get('private', '/healthz')).status).toBe(200);
});

it('exits cleanly without Postgres', async () => {
  api = await startApi({DATABASE_URL: 'postgres://sofa:sofa@localhost:1/sofa'});

  api.process.kill('SIGTERM');

  expect(await once(api.process, 'exit')).toEqual([0, null]);
});

it.each([
  '/internal/report',
  '/internal/messages',
  '/internal/config',
  '/internal/git-credential',
  '/internal/commands',
  '/internal/mcp',
  '/internal/provider-tokens',
])('only serves %s on the internal listener', async path => {
  api = await startApi();

  expect((await api.get('internal', path)).status).toBe(401);
  expect((await api.get('private', path)).status).toBe(404);
  expect((await api.get('public', path)).status).toBe(404);
});

it('refuses to start with a GitHub App that is not complete', () => {
  const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, SOFA_GITHUB_APP_ID: '1', SOFA_GITHUB_APP_PRIVATE_KEY: 'secret-key'},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain(
    'SOFA_GITHUB_INSTALLATION_ID, SOFA_GITHUB_OWNER, SOFA_GITHUB_CLIENT_ID, SOFA_GITHUB_CLIENT_SECRET missing',
  );
  expect(stderr).not.toContain('secret-key');
});

it.each([
  {SOFA_NTFY_URL: 'https://ntfy.sh/secret-topic?auth=secret-token'},
  {SOFA_NTFY_URL: 'https://[ntfy.sh/secret-topic'},
  {SOFA_NTFY_URL: 'https://ntfy.sh/topic', SOFA_NTFY_TOKEN: 'secret token'},
  {SOFA_NTFY_TOKEN: 'secret-token'},
])('refuses to start with invalid alert settings, without showing them', env => {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, ...env},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain('SOFA_NTFY_');
  expect(stdout + stderr).not.toMatch(/secret[- ]t/);
});

it.each(['', 'secret', 'secret'.repeat(11).slice(0, 64)])(
  'refuses to start with the invalid encryption key "%s", without showing it',
  key => {
    const {status, stdout, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
      env: {...process.env, SOFA_TOKEN_ENCRYPTION_KEY: key},
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stderr).toContain('Invalid SOFA_TOKEN_ENCRYPTION_KEY');
    expect(stdout + stderr).not.toContain('secret');
  },
);

it.each([
  '',
  'secret',
  'http://secret.example',
  'https://secret.example/path',
  'https://user:secret@sofa.example',
])('refuses to start with the private address "%s", without showing it', url => {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, SOFA_PRIVATE_URL: url},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain('Invalid SOFA_PRIVATE_URL');
  expect(stdout + stderr).not.toContain('secret');
});

it.each([
  [{SOFA_METORIAL_WEBHOOK_SECRET: 'secret with spaces'}, 'Invalid SOFA_METORIAL_WEBHOOK_SECRET'],
  [{SOFA_GITHUB_APP_SLUG: 'sofa[bot]'}, 'Invalid SOFA_GITHUB_APP_SLUG'],
  [{SOFA_WEBHOOK_HOST: 'https://sofa.example'}, 'Invalid SOFA_WEBHOOK_HOST'],
])('refuses to start with the webhook settings %j', (env, problem) => {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, ...env},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain(problem);
  expect(stdout + stderr).not.toContain('secret');
});

/** Returns the settings of a complete GitHub App, except for its slug. */
function gitHubAppEnv(): NodeJS.ProcessEnv {
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  return {
    SOFA_GITHUB_APP_ID: '1',
    SOFA_GITHUB_INSTALLATION_ID: '2',
    SOFA_GITHUB_OWNER: 'nat-e',
    SOFA_GITHUB_APP_PRIVATE_KEY: privateKey.export({type: 'pkcs8', format: 'pem'}).toString(),
    SOFA_GITHUB_CLIENT_ID: 'client-id',
    SOFA_GITHUB_CLIENT_SECRET: 'client-secret',
  };
}

it('refuses to start with webhooks and a GitHub App without its slug', () => {
  const {status, stdout, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, ...gitHubAppEnv(), SOFA_METORIAL_WEBHOOK_SECRET: 'secret'},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain('the GitHub App need SOFA_GITHUB_APP_SLUG');
  expect(stdout + stderr).not.toContain('secret');
});

describe.each(['SOFA_RECONCILE_INTERVAL_MS', 'SOFA_PROVIDER_REFRESH_INTERVAL_MS'])(
  '%s',
  variable => {
    it.each(['30s', '0', '-1', '2147483648'])('refuses to start with "%s"', milliseconds => {
      const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
        env: {...process.env, [variable]: milliseconds},
        encoding: 'utf8',
      });

      expect(status).toBe(1);
      expect(stderr).toContain(`Invalid ${variable} "${milliseconds}"`);
    });
  },
);

it.each(['30m', '0', '-1', '1.5', '', '9'.repeat(16)])(
  'refuses to start with %j idle minutes',
  minutes => {
    const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
      env: {...process.env, SOFA_IDLE_SLEEP_MINUTES: minutes},
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stderr).toContain(`Invalid SOFA_IDLE_SLEEP_MINUTES "${minutes}"`);
  },
);

it.each(['http', '', '-1', '80.5', '65536'])('refuses to start on the port "%s"', port => {
  const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
    env: {...process.env, PUBLIC_PORT: port},
    encoding: 'utf8',
  });

  expect(status).toBe(1);
  expect(stderr).toContain(`Invalid port "${port}"`);
});

it('answers for the domain of previews itself, instead of the app', async () => {
  api = await startApi({SOFA_PREVIEW_DOMAIN: 'preview.example'});
  const {hostname, port} = new URL((await api.get('public', '/')).url);

  const request = sendRequest({hostname, port, headers: {host: 'preview.example'}}).end();
  const [response]: IncomingMessage[] = await once(request, 'response');

  expect(response?.statusCode).toBe(404);
  expect(response?.headers['referrer-policy']).toBe('no-referrer');
  response?.resume();
});

it.each(['', 'example', 'https://preview.example', '*.preview.example', 'preview.example:443'])(
  'refuses to start with the preview domain "%s"',
  domain => {
    const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
      env: {...process.env, SOFA_PREVIEW_DOMAIN: domain},
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stderr).toContain(`Invalid SOFA_PREVIEW_DOMAIN "${domain}"`);
  },
);

it.each(['', 'ssh-ed25519 AAAA', 'ssh-rsa AAAAB3NzaC1yc2E='])(
  'refuses to start with the gateway key "%s"',
  key => {
    const {status, stderr} = spawnSync(process.execPath, ['src/main.ts'], {
      env: {...process.env, SOFA_GATEWAY_SSH_PUBLIC_KEY: key},
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stderr).toContain('Invalid SOFA_GATEWAY_SSH_PUBLIC_KEY');
  },
);
