import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {API_VERSION_HEADER} from '@sofa/contract';
import {afterEach, describe, expect, it} from 'vitest';

interface Api {
  process: ChildProcess;
  /** Requests a path of a listener, as the current CLI unless `cliVersion` says otherwise. */
  get(listener: string, path: string, cliVersion?: string | null): Promise<Response>;
}

let api: Api;

/** Starts the API as a deploy does, on free ports, and waits until it listens on all three. */
async function startApi(env: NodeJS.ProcessEnv = {}): Promise<Api> {
  const child = spawn(process.execPath, ['src/main.ts'], {
    env: {...process.env, PUBLIC_PORT: '0', PRIVATE_PORT: '0', INTERNAL_PORT: '0', ...env},
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const ports = new Map<string, number>();
  const lines = createInterface({input: child.stdout});
  for await (const line of lines) {
    const entry = JSON.parse(line);
    if (entry.message === 'Listening') {
      ports.set(entry.listener, entry.port);
    }
    if (ports.size === 3) {
      break;
    }
  }
  child.stdout.resume();

  return {
    process: child,
    get(listener, path, cliVersion = '0.1.0') {
      const headers = new Headers();
      if (cliVersion !== null) {
        headers.set(API_VERSION_HEADER, cliVersion);
      }
      return fetch(`http://localhost:${ports.get(listener)}${path}`, {headers});
    },
  };
}

afterEach(() => {
  api.process.kill('SIGKILL');
});

describe('with Postgres', () => {
  it('serves the status and probes on the private listener', async () => {
    api = await startApi({SOFA_VERSION: 'sha-1234567'});

    const status = await api.get('private', '/v1/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      version: 'sha-1234567',
      minCliVersion: '0.1.0',
      database: 'ok',
      paused: false,
      maxLargeWorkspaces: 4,
    });

    const health = await api.get('private', '/healthz', null);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ok: true});

    const readiness = await api.get('private', '/readyz', null);
    expect(readiness.status).toBe(200);
    expect(await readiness.json()).toEqual({ok: true, database: 'ok'});
  });

  it('asks missing, malformed and outdated CLI versions to upgrade', async () => {
    api = await startApi();

    for (const cliVersion of [null, 'latest', '0.1.0-beta.1', '0.0.9']) {
      const response = await api.get('private', '/v1/status', cliVersion);
      expect(response.status).toBe(426);
      expect(await response.json()).toEqual({
        error: {
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'sofa CLI >= 0.1.0 required',
          minVersion: '0.1.0',
        },
      });
    }
  });

  it('serves nothing on the public and internal listeners', async () => {
    api = await startApi();

    for (const listener of ['public', 'internal']) {
      for (const path of ['/', '/healthz', '/readyz', '/v1/status']) {
        const response = await api.get(listener, path);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({error: {code: 'NOT_FOUND', message: 'Not found'}});
      }
    }
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('exits cleanly on %s', async signal => {
    api = await startApi();
    await api.get('private', '/v1/status');

    api.process.kill(signal);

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
