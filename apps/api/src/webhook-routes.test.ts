import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import type {Server} from 'node:http';
import {type AddressInfo, connect} from 'node:net';
import type {IngestEventResponse} from '@sofa/contract';
import type {Hono} from 'hono';
import {Client} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestManager, FakeCluster} from '../test/fake-cluster.ts';
import {projectConfig} from '../test/fixtures.ts';
import {createApp} from './app.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import type {EventRouter} from './event-router.ts';
import {createProject} from './project-store.ts';
import {createPublicServer} from './public-server.ts';
import {createWebhookRoutes, parseWebhookSecret} from './webhook-routes.ts';
import {createWorkspace} from './workspace-store.ts';

const SECRET = 'whsec_very-secret';
const OTHER_SECRET = 'whsec_other';
const PAYLOAD_TEXT = 'untrusted text of a stranger';
const MIB = 1_048_576;
const PATH = '/webhooks/metorial';

const COMMENT_EVENT = {
  id: 'evt_1',
  type: 'callback.triggered',
  data: {
    provider: 'github',
    trigger: 'issue_comment',
    payload: {
      action: 'created',
      repository: {full_name: 'nat-e/app'},
      sender: {login: 'reviewer'},
      issue: {number: 1, title: PAYLOAD_TEXT, pull_request: {}},
      comment: {body: PAYLOAD_TEXT},
    },
  },
};

let database: Database;
let sql: Client;
let events: EventRouter;
let app: Hono;
let logs: string;
/** The signatures sent by a test, which must not be logged. */
let sentSignatures: string[];

beforeEach(async () => {
  logs = '';
  sentSignatures = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(line => {
    logs += line;
    return true;
  });
  database = new Database(databaseUrl());
  sql = new Client({connectionString: databaseUrl()});
  await sql.connect();
  const manager = createTestManager(database, new FakeCluster());
  vi.spyOn(manager, 'requestSchedule').mockResolvedValue();
  ({events} = manager);
  app = createWebhookApp(SECRET);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await database.close();
  await sql.end();

  // Whatever a test does
  for (const secret of [SECRET, OTHER_SECRET, PAYLOAD_TEXT, ...sentSignatures]) {
    expect(logs).not.toContain(secret);
  }
});

function createWebhookApp(secret: string | null): Hono {
  const webhookApp = createApp('public');
  webhookApp.route('/webhooks', createWebhookRoutes({secret, events}));
  return webhookApp;
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** Returns the signature of a body at a time, in hexadecimal. */
function sign(body: string, time: number | string = unixNow(), secret = SECRET): string {
  const signature = createHmac('sha256', secret).update(`${time}.${body}`).digest('hex');
  sentSignatures.push(signature);
  return signature;
}

/** Returns the headers of a delivery that Metorial signed now. */
function signedHeaders(body: string): Record<string, string> {
  const time = unixNow();
  return {
    'metorial-event-id': 'evt_1',
    'metorial-event-type': 'callback.triggered',
    'metorial-signature': `t=${time},v1=${sign(body, time)}`,
  };
}

/** Sends a webhook, which is signed unless `headers` say otherwise. */
async function send(
  body: string,
  headers: Record<string, string> = {},
): Promise<{status: number; answer: unknown}> {
  const response = await app.request(PATH, {
    method: 'POST',
    headers: {...signedHeaders(body), ...headers},
    body,
  });
  return {status: response.status, answer: await response.json()};
}

function ignored(reason: string): IngestEventResponse {
  return {ok: true, outcome: 'ignored', workspaceId: null, ruleId: null, reason};
}

async function countReceived(): Promise<number> {
  return (await sql.query('SELECT FROM "ReceivedEvent"')).rowCount ?? 0;
}

describe('parseWebhookSecret', () => {
  it('returns the secret, or null without one', () => {
    expect(parseWebhookSecret({SOFA_METORIAL_WEBHOOK_SECRET: SECRET})).toBe(SECRET);
    expect(parseWebhookSecret({SOFA_GITHUB_APP_ID: '1'})).toBeNull();
  });

  it.each(['', ' ', 'very secret', 'secret\n', 'sécret'])(
    'refuses %j without showing it',
    secret => {
      expect(() => parseWebhookSecret({SOFA_METORIAL_WEBHOOK_SECRET: secret})).toThrow(
        /^Invalid SOFA_METORIAL_WEBHOOK_SECRET: it must be printable ASCII without spaces$/,
      );
    },
  );

  it('needs the slug of the GitHub App if there is one', () => {
    const env = {SOFA_METORIAL_WEBHOOK_SECRET: SECRET, SOFA_GITHUB_APP_ID: '1'};

    expect(() => parseWebhookSecret(env)).toThrow('need SOFA_GITHUB_APP_SLUG');
    expect(parseWebhookSecret({...env, SOFA_GITHUB_APP_SLUG: 'sofa'})).toBe(SECRET);
  });
});

describe('a webhook with a valid signature', () => {
  it('goes to the workspace that it is about, once', async () => {
    await createProject(database, projectConfig({name: 'life'}));
    const workspace = await createWorkspace(database, {
      project: 'life',
      links: [{source: 'github', externalId: 'nat-e/app#1'}],
    });
    const body = JSON.stringify(COMMENT_EVENT);

    const delivered: IngestEventResponse = {
      ok: true,
      outcome: 'messaged_workspace',
      workspaceId: workspace?.id ?? '',
      ruleId: null,
      reason: null,
    };
    expect(await send(body)).toEqual({status: 200, answer: delivered});
    expect(await send(body)).toMatchObject({status: 200, answer: {outcome: 'deduped'}});

    const {rows} = await sql.query('SELECT "dedupKey", source, "eventType" FROM "ReceivedEvent"');
    expect(rows).toEqual([
      {dedupKey: 'metorial:evt_1', source: 'github', eventType: 'pull_request.comment'},
    ]);
    expect((await sql.query('SELECT text FROM "Message"')).rows).toEqual([
      {text: expect.stringContaining(PAYLOAD_TEXT)},
    ]);
  });

  it('can have the signature of a new secret next to that of the old one', async () => {
    const body = '{"type":"ping"}';
    const time = unixNow();
    const signature = [`v1=${sign(body, time, OTHER_SECRET)}`, `v1=${sign(body, time)}`];

    expect(
      await send(body, {'metorial-signature': `t=${time}, ${signature.join(', ')}`}),
    ).toMatchObject({status: 200});
  });

  it('can be up to 5 minutes old, as clocks differ', async () => {
    const body = '{"type":"ping"}';
    for (const time of [unixNow() - 295, unixNow() + 295]) {
      const {status} = await send(body, {'metorial-signature': `t=${time},v1=${sign(body, time)}`});
      expect(status).toBe(200);
    }
  });

  it.each([
    ['its header', '', {'metorial-event-type': 'ping', 'metorial-event-id': ''}],
    ['its body', '{"type":"ping"}', {'metorial-event-id': ''}],
  ])('is only acknowledged if %s says that it is a ping', async (_place, body, headers) => {
    const handle = vi.spyOn(events, 'handle');

    expect(await send(body, headers)).toEqual({status: 200, answer: ignored('ping')});

    expect(handle).not.toHaveBeenCalled();
    expect(await countReceived()).toBe(0);
  });

  it('is ignored if Sofa has no use for it', async () => {
    const body = JSON.stringify({type: 'integration.created', data: {name: PAYLOAD_TEXT}});

    expect(await send(body)).toEqual({status: 200, answer: ignored('unsupported_event')});
    expect(logs).toContain('"reason":"unsupported_event"');
  });

  it.each(['', '{"type": "untrusted text of a stranger', '[]', 'null', '1'])(
    'is refused with the body %j',
    async body => {
      expect(await send(body)).toMatchObject({
        status: 400,
        answer: {error: {code: 'VALIDATION_ERROR'}},
      });
    },
  );

  it.each(['', 'a b', 'a'.repeat(201)])('is refused with the ID %j', async id => {
    const body = JSON.stringify(COMMENT_EVENT);

    expect(await send(body, {'metorial-event-id': id})).toMatchObject({
      status: 400,
      answer: {error: {code: 'VALIDATION_ERROR', message: 'Invalid metorial-event-id'}},
    });
  });

  it('can come again after Postgres failed, whose error does not show it', async () => {
    const body = JSON.stringify(COMMENT_EVENT);
    await sql.query('ALTER TABLE "ReceivedEvent" RENAME TO "Renamed"');
    try {
      expect(await send(body)).toMatchObject({status: 500});
    } finally {
      await sql.query('ALTER TABLE "Renamed" RENAME TO "ReceivedEvent"');
    }
    expect(logs).toContain('"message":"Request failed"');

    expect(await send(body)).toMatchObject({status: 200, answer: {outcome: 'no_match'}});
  });
});

describe('a webhook without a valid signature', () => {
  const body = JSON.stringify(COMMENT_EVENT);
  const now = unixNow();
  const valid = createHmac('sha256', SECRET).update(`${now}.${body}`).digest('hex');
  const zeros = '0'.repeat(64);

  it.each([
    ['is missing', ''],
    ['has no time', `v1=${valid}`],
    ['has no signature', `t=${now}`],
    ['is something else', 'Bearer abc'],
    ['has the time twice', `t=${now},t=${now},v1=${valid}`],
    ['has another time too', `t=${now},t=1,v1=${valid}`],
    ['has a time that is no number', `t=${now}a,v1=${valid}`],
    ['has a time that is too long', `t=${'1'.repeat(13)},v1=${valid}`],
    ['has more than 8 signatures', `t=${now},${`v1=${zeros},`.repeat(8)}v1=${valid}`],
    ['is too short', `t=${now},v1=${valid.slice(2)}`],
    ['is too long', `t=${now},v1=${valid}00`],
    ['is not hexadecimal', `t=${now},v1=${'g'.repeat(64)}`],
    ['is wrong', `t=${now},v1=${zeros}`],
    ['is of another version', `t=${now},v0=${valid}`],
    ['is for another time', `t=${now - 1},v1=${valid}`],
  ])('is refused if it %s', async (_problem, signature) => {
    const run = vi.spyOn(database, 'run');

    expect(await send(body, {'metorial-signature': signature})).toEqual({
      status: 401,
      answer: {error: {code: 'UNAUTHORIZED', message: 'Invalid signature'}},
    });

    expect(run).not.toHaveBeenCalled();
  });

  it.each([-301, 301])('is refused if it was signed %i seconds from now', async offset => {
    const run = vi.spyOn(database, 'run');
    vi.useFakeTimers({now: Date.now(), toFake: ['Date']});
    const time = unixNow() + offset;

    const {status} = await send(body, {
      'metorial-signature': `t=${time},v1=${sign(body, time)}`,
    });

    expect(status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('is refused if its body or secret is another', async () => {
    const time = unixNow();
    for (const signature of [sign(`${body} `, time), sign(body, time, OTHER_SECRET)]) {
      const {status} = await send(body, {'metorial-signature': `t=${time},v1=${signature}`});
      expect(status).toBe(401);
    }
  });

  it('is refused before its body is read as JSON', async () => {
    expect((await send('{', {'metorial-signature': ''})).status).toBe(401);
    expect((await send('', {'metorial-signature': '', 'metorial-event-type': 'ping'})).status).toBe(
      401,
    );
  });
});

it('refuses all webhooks without a secret', async () => {
  app = createWebhookApp(null);

  expect(await send('{"type":"ping"}')).toEqual({
    status: 503,
    answer: {
      error: {code: 'WEBHOOK_NOT_CONFIGURED', message: 'Sofa has no Metorial webhook secret'},
    },
  });
});

describe('a body', () => {
  it('can have exactly 1 MiB', async () => {
    const start = '{"type":"ping","a":"';
    const body = `${start}${'a'.repeat(MIB - start.length - 2)}"}`;

    expect((await send(body)).status).toBe(200);
  });

  /** Sends a body in parts, without its length. */
  async function stream(source: UnderlyingDefaultSource<Uint8Array>): Promise<Response> {
    // Node needs `duplex` for a stream, which the types do not know
    const init = {method: 'POST', body: new ReadableStream(source), duplex: 'half'};
    return app.request(PATH, init);
  }

  it('is cancelled once it is larger', async () => {
    const cancel = vi.fn<() => void>();
    let chunkCount = 0;

    const response = await stream({
      pull(controller) {
        chunkCount++;
        controller.enqueue(new Uint8Array(65_536));
      },
      cancel,
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({error: {code: 'PAYLOAD_TOO_LARGE'}});
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(chunkCount).toBeLessThan(20);
  });

  it('is cancelled if it is not there after 10 seconds, even if a part of it comes often', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn<() => void>();
    let interval: NodeJS.Timeout | undefined;
    const pending = stream({
      start(controller) {
        interval = setInterval(() => {
          controller.enqueue(new Uint8Array(1));
        }, 1_000);
      },
      cancel() {
        clearInterval(interval);
        cancel();
      },
    });
    let isAnswered = false;
    void pending.then(() => {
      isAnswered = true;
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(isAnswered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const response = await pending;
    expect(response.status).toBe(408);
    expect(await response.json()).toMatchObject({error: {code: 'REQUEST_TIMEOUT'}});
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('on the public listener', () => {
  let server: Server;
  let port: number;
  let close: () => Promise<void>;

  beforeEach(async () => {
    const publicServer = createPublicServer({
      database,
      cluster: new FakeCluster(),
      previewDomain: 'k-labs.example',
      webhookHost: 'sofa.k-labs.example',
      fallbackApp: app,
      drainTimeoutMs: 300,
    });
    ({server} = publicServer);
    close = () => publicServer.close();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    ({port} = server.address() as AddressInfo);
  });

  afterEach(() => close());

  /** Sends the start of a webhook as it is, and returns all that the server answers until it closes. */
  async function sendRaw(headers: string[], body: string | Buffer): Promise<string> {
    const socket = connect({host: '127.0.0.1', port});
    let received = '';
    socket.setEncoding('latin1').on('data', data => {
      received += data;
    });
    socket.on('error', () => undefined);
    socket.write(
      [`POST ${PATH} HTTP/1.1`, 'Host: sofa.k-labs.example', ...headers, '', ''].join('\r\n'),
    );
    socket.write(body);
    // Not with `once`, as the server also resets a connection that still sends
    await new Promise<void>(resolve => {
      socket.on('close', () => {
        resolve();
      });
    });
    return received;
  }

  it('answers a body that is too large at once, by its length alone', async () => {
    const run = vi.spyOn(events, 'handle');

    const answer = await sendRaw([`Content-Length: ${MIB + 1}`], '');

    expect(answer).toMatch(/^HTTP\/1\.1 413 .*PAYLOAD_TOO_LARGE/s);
    expect(run).not.toHaveBeenCalled();
  });

  it('answers a body of unknown length once it is too large', async () => {
    const size = 2 * MIB;

    const answer = await sendRaw(
      ['Transfer-Encoding: chunked'],
      Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size)]),
    );

    expect(answer).toMatch(/^HTTP\/1\.1 413 .*PAYLOAD_TOO_LARGE/s);
  });

  it('answers a sender that stops halfway after 10 seconds', async () => {
    const startedAt = performance.now();

    const answer = await sendRaw(['Content-Length: 100'], '{');

    expect(answer).toMatch(/^HTTP\/1\.1 408 .*REQUEST_TIMEOUT/s);
    expect(performance.now() - startedAt).toBeGreaterThan(9_900);
    expect(performance.now() - startedAt).toBeLessThan(13_000);
  });
});
