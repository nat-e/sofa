import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {afterEach, beforeEach, expect, it, onTestFinished} from 'vitest';
import {bundle, publishProvider} from './publish-provider.ts';

const ENTRY_POINT = fileURLToPath(new URL('./workspace-tools-server.ts', import.meta.url));
const PROVIDER = {slug: 'sofa-workspaces', description: 'Tools', entryPoint: ENTRY_POINT};

/** The part of Metorial's API that publishes custom providers. */
let server: Server;
let apiUrl: string;
let slug: string;
/** The statuses of each version, one for each look at it. The last one stays. */
let statuses: string[];
let versionCount: number;
let requests: Array<{request: string; authorization?: string; body?: Record<string, unknown>}>;

beforeEach(async () => {
  slug = PROVIDER.slug;
  statuses = ['queued', 'deploying', 'deployment_succeeded'];
  versionCount = 0;
  requests = [];
  server = createServer(async (message, response) => {
    const request = `${message.method} ${message.url?.split('?')[0]}`;
    const body = await text(message);
    const {authorization} = message.headers;
    requests.push({request, authorization, body: body ? JSON.parse(body) : undefined});
    const answer = respond(request);
    response.writeHead(answer === undefined ? 404 : 200).end(JSON.stringify(answer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
});

function respond(request: string): unknown {
  const customProvider = {id: 'cpr_1', provider: {slug}};
  const version = (index: number, status = 'queued') => ({
    index,
    status,
    deployment: {id: 'cpd_1'},
  });
  switch (request) {
    case 'GET /custom-providers':
      return {
        items: [{id: 'cpr_0', provider: null}, ...(versionCount > 0 ? [customProvider] : [])],
      };
    case 'POST /custom-providers':
      versionCount = 1;
      return {...customProvider, provider: null};
    case 'POST /custom-provider-versions':
      versionCount++;
      return version(versionCount);
    case 'GET /custom-provider-versions': {
      const status = statuses.length > 1 ? statuses.shift() : statuses[0];
      return {
        items: Array.from({length: versionCount}, (_, index) =>
          index + 1 === versionCount
            ? version(index + 1, status)
            : version(index + 1, 'deployment_succeeded'),
        ).toReversed(),
      };
    }
    case 'GET /custom-providers/cpr_1':
      return customProvider;
    case 'GET /custom-provider-deployments/cpd_1/logs':
      return {logs: 'No such package'};
    default:
      return undefined;
  }
}

function publish(timeoutMs = 5_000): Promise<number> {
  return publishProvider(PROVIDER, {apiKey: 'key', apiUrl, pollMs: 1, timeoutMs});
}

it('creates the provider the first time, then publishes new versions', async () => {
  const from = {
    type: 'function',
    runtime: {identifier: 'nodejs', version: '24.x'},
    env: {},
    files: await bundle(ENTRY_POINT),
  };

  expect(await publish()).toBe(1);
  statuses = ['deploying', 'deployment_succeeded'];
  expect(await publish()).toBe(2);

  expect(requests.filter(({request}) => request.startsWith('POST'))).toEqual([
    {
      request: 'POST /custom-providers',
      authorization: 'Bearer key',
      body: {name: 'sofa-workspaces', description: 'Tools', from},
    },
    {
      request: 'POST /custom-provider-versions',
      authorization: 'Bearer key',
      body: {custom_provider_id: 'cpr_1', from},
    },
  ]);
});

it('fails with the logs of a deployment that fails', async () => {
  statuses = ['deploying', 'deployment_failed'];

  await expect(publish()).rejects.toThrow('could not deploy version 1: {"logs":"No such package"}');
});

it('fails when the deployment takes too long', async () => {
  statuses = ['queued'];

  await expect(publish(20)).rejects.toThrow('has not deployed sofa-workspaces in time');
});

it('fails when the tools would get other names', async () => {
  slug = 'sofa-workspaces-2';

  await expect(publish()).rejects.toThrow('gave the slug sofa-workspaces-2');
});

it('fails when Metorial refuses a request, without the key', async () => {
  server.removeAllListeners('request');
  server.on('request', (_message, response) => {
    response.writeHead(403).end('Forbidden');
  });

  const error = await publish().catch((reason: unknown) => reason);

  expect(String(error)).toContain('HTTP 403: Forbidden');
  expect(String(error)).not.toContain('key');
});

it('bundles a module that runs with the packages it names', async () => {
  const files = await bundle(ENTRY_POINT);

  expect(files.map(({filename}) => filename)).toEqual(['package.json', 'index.js']);
  const [packageJson, index] = files.map(({content}) => content);
  expect(JSON.parse(packageJson ?? '')).toMatchObject({
    main: 'index.js',
    type: 'module',
    dependencies: {
      '@metorial/mcp-server': expect.stringMatching(/^\d/),
      'zod': expect.stringMatching(/^\d/),
    },
  });

  // In this package, to find them
  const directory = mkdtempSync(join(import.meta.dirname, '../.test-'));
  onTestFinished(() => {
    rmSync(directory, {recursive: true});
  });
  writeFileSync(join(directory, 'index.mjs'), index ?? '');
  const {default: bundled} = await import(pathToFileURL(join(directory, 'index.mjs')).href);
  expect(await bundled.discover()).toMatchObject({server: {info: {name: 'sofa-workspaces'}}});
});
