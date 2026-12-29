import {once} from 'node:events';
import {createServer, type RequestListener, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {inspect} from 'node:util';
import {type PrepareConfig, PrepareConfigSchema} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {fetchPodConfig, prepareEnvironment} from './pod-config.ts';

const CONFIG: PrepareConfig = {
  repos: [],
  setupCommand: null,
  devTools: [],
  environment: {API_KEY: 'made-up-value'},
};

let server: Server;
/** The answers of the control plane to the next requests. Later ones get the config. */
let answers: RequestListener[];
let requestCount: number;

beforeEach(async () => {
  answers = [];
  requestCount = 0;
  server = createServer((request, response) => {
    requestCount++;
    expect([request.method, request.url]).toEqual(['GET', '/internal/config']);
    expect(request.headers.authorization).toBe('Bearer token');
    const answer = answers.shift();
    if (answer) {
      answer(request, response);
    } else {
      response.end(JSON.stringify(CONFIG));
    }
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
});

afterEach(() => {
  server.close();
  server.closeAllConnections();
  vi.unstubAllEnvs();
});

function fetchConfig(options: {timeoutMs?: number; signal?: AbortSignal} = {}) {
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  const apiUrl = `http://localhost:${port}`;
  return fetchPodConfig(PrepareConfigSchema, {apiUrl, token: 'token', retryMs: 10, ...options});
}

const FAILURES: Array<[string, RequestListener]> = [
  [
    'a refusal',
    (_request, response) => {
      response.writeHead(401).end();
    },
  ],
  [
    'no answer',
    request => {
      request.destroy();
    },
  ],
  [
    'text',
    (_request, response) => {
      response.end('made-up-value');
    },
  ],
  [
    'half of the config',
    (_request, response) => {
      response.end(JSON.stringify(CONFIG).slice(0, -1));
    },
  ],
  [
    'a connection that breaks',
    (_request, response) => {
      response.writeHead(200, {'content-length': 1_000});
      response.write(JSON.stringify(CONFIG), () => {
        response.destroy();
      });
    },
  ],
  [
    'an invalid config',
    (_request, response) => {
      response.end(JSON.stringify({...CONFIG, devTools: 'made-up-value'}));
    },
  ],
];

it('tries again whatever fails', async () => {
  answers = FAILURES.map(([, answer]) => answer);

  expect(await fetchConfig({timeoutMs: 10_000})).toEqual(CONFIG);
  expect(requestCount).toBe(FAILURES.length + 1);
});

it.each(FAILURES)(
  'gives up after a while with %s, and never shows a value',
  async (_name, answer) => {
    answers = Array.from({length: 1_000}, () => answer);

    const error: unknown = await fetchConfig({timeoutMs: 200}).catch((reason: unknown) => reason);

    expect(error).toMatchObject({message: 'The control plane gave no config in time'});
    expect(inspect(error)).not.toContain('made-up');
  },
);

it('says why the control plane refuses', async () => {
  const error = {code: 'SECRET_UNREADABLE', message: 'The secret API_KEY cannot be decrypted'};
  answers = Array.from({length: 1_000}, () => (_request, response) => {
    response.writeHead(500).end(JSON.stringify({error}));
  });

  await expect(fetchConfig({timeoutMs: 200})).rejects.toMatchObject({
    cause: {message: error.message},
  });
});

it('stops at once with the reason of the signal', async () => {
  const stopping = new AbortController();
  const reason = new Error('Stopped');
  answers = [
    () => {
      stopping.abort(reason);
    },
  ];

  await expect(fetchConfig({signal: stopping.signal})).rejects.toBe(reason);
  expect(requestCount).toBe(1);
});

it('adds variables next to those that are there, and removes the token', () => {
  vi.stubEnv('TAKEN', 'before');
  vi.stubEnv('NEW', undefined);
  vi.stubEnv('TOKEN', 'token');

  prepareEnvironment({TAKEN: 'after', NEW: 'a\n$(b) "c"', TOKEN: 'mine'}, 'TOKEN');

  const {TAKEN, NEW, TOKEN} = process.env;
  expect({TAKEN, NEW, TOKEN}).toEqual({TAKEN: 'before', NEW: 'a\n$(b) "c"', TOKEN: undefined});
});
