import {once} from 'node:events';
import {createServer, type RequestListener} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {type Alert, createAlerter} from './alerts.ts';

const TOPIC = 'secret-topic';
const TOKEN = 'tk_secret-token';
const URL_AND_TOKEN = {SOFA_NTFY_URL: `https://ntfy.sh/${TOPIC}`, SOFA_NTFY_TOKEN: TOKEN};
const FAILED: Alert = {kind: 'workspace_failed', workspaceName: 'taxes', projectName: 'life'};

const ALERTS: Alert[] = [
  {kind: 'provider_login', provider: 'openai'},
  {kind: 'workspace_waiting', workspaceName: 'taxes', projectName: 'life'},
  FAILED,
  {kind: 'workspace_proposed', workspaceName: 'taxes', projectName: 'life'},
  {kind: 'workspace_wake_limit', workspaceName: 'taxes', projectName: 'life'},
  {kind: 'mac_away'},
  {kind: 'real_phone_unavailable', state: 'unplugged'},
  {kind: 'real_phone_unavailable', state: 'untrusted'},
  {kind: 'real_phone_unavailable', state: 'quarantined'},
  {kind: 'prepare_failed', projectName: 'life'},
  {kind: 'schedule_paused', scheduleName: 'nightly', projectName: 'life'},
  {kind: 'rule_paused', ruleName: 'Fehler für Ada ✨', projectName: 'life'},
];

const realFetch = globalThis.fetch;
const fetchMock = vi.fn<typeof fetch>();
/** Everything logged so far. */
let output: string;

beforeEach(() => {
  output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output += String(chunk);
    return true;
  });
  fetchMock.mockReset().mockImplementation(async () => new Response(null));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Returns the lines logged so far, without their times. */
function logged(): unknown[] {
  return output
    .split('\n')
    .filter(line => line !== '')
    .map(line => ({...JSON.parse(line), time: undefined}));
}

/** Makes requests go to a real server on this machine, instead of `ntfy`. */
async function serveNtfy(listener: RequestListener): Promise<void> {
  const server = createServer(listener);
  server.listen(0, 'localhost');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  fetchMock.mockImplementation((_url, init) => realFetch(`http://localhost:${port}/`, init));
}

/** Makes requests wait until they are aborted. */
function hangFetch(): void {
  fetchMock.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        });
      }),
  );
}

describe('createAlerter', () => {
  it.each([{}, {SOFA_NTFY_URL: ''}, {SOFA_NTFY_URL: '', SOFA_NTFY_TOKEN: ''}])(
    'only logs alerts with %j',
    async env => {
      const alerter = createAlerter(env);

      alerter.notify(FAILED);
      await alerter.drain();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(logged()).toEqual([
        {level: 'info', message: 'Alert', kind: 'workspace_failed', subject: 'taxes (life)'},
      ]);
    },
  );

  it.each(['https://ntfy.sh/secret-topic', 'https://ntfy.example.com:8443/base/secret-topic'])(
    'accepts the URL %s',
    url => {
      expect(() => createAlerter({SOFA_NTFY_URL: url})).not.toThrow();
    },
  );

  it.each([
    'secret-topic',
    'http://ntfy.sh/secret-topic',
    'https://ntfy.sh',
    'https://ntfy.sh/',
    'https://ntfy.sh///',
    'https://ntfy.sh//secret-topic',
    'https://ntfy.sh/secret-topic/',
    'https://ntfy.sh/secret-topic/..',
    'https://ntfy.sh/secret-topic?auth=1',
    'https://ntfy.sh/secret-topic?',
    'https://ntfy.sh/secret-topic#part',
    'https://ntfy.sh/secret-topic#',
    'https://secret-user@ntfy.sh/secret-topic',
    'https://:secret-password@ntfy.sh/secret-topic',
    'https://ntfy.sh\\secret-topic',
    'https://ntfy.sh/secret topic',
    ' https://ntfy.sh/secret-topic',
    'https://ntfy.sh/secret-topic\n',
    'https://ntfy.sh/secret-\u0000topic',
    'https://[secret/topic',
  ])('refuses the URL %j without repeating it', url => {
    const error = catchError(() => createAlerter({SOFA_NTFY_URL: url}));

    expect(error.message).toMatch(/^Invalid SOFA_NTFY_URL: /);
    // Node also prints the cause and other fields of an error that ends it
    expect(error.cause).toBeUndefined();
    expect(Object.keys(error)).toEqual([]);
    expect(error.message).not.toMatch(/secret|ntfy\.sh/);
  });

  it.each(['secret token', 'secret\n', 'secret\u0000', 'sécret', ' '])(
    'refuses the token %j without repeating it',
    token => {
      const error = catchError(() => createAlerter({...URL_AND_TOKEN, SOFA_NTFY_TOKEN: token}));

      expect(error.message).toBe(
        'Invalid SOFA_NTFY_TOKEN: it must be printable ASCII without spaces',
      );
    },
  );

  it('refuses a token without a URL', () => {
    const error = catchError(() => createAlerter({SOFA_NTFY_TOKEN: TOKEN}));

    expect(error.message).toBe('SOFA_NTFY_TOKEN needs SOFA_NTFY_URL');
  });
});

function catchError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error('Nothing was thrown');
}

describe('notify', () => {
  it('sends the kind and the names, and nothing else', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const alerter = createAlerter(URL_AND_TOKEN);

    alerter.notify(FAILED);
    await alerter.drain();

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(new URL(URL_AND_TOKEN.SOFA_NTFY_URL), {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Title': 'Workspace failed',
        'Priority': 'high',
        'Tags': 'rotating_light',
        'User-Agent': 'sofa-api',
        'Authorization': `Bearer ${TOKEN}`,
      },
      body: 'taxes (life)',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(5_000);
    expect(output).toBe('');
  });

  it('sends every kind of alert through a real request', async () => {
    const received: unknown[] = [];
    await serveNtfy(async (request, response) => {
      const chunks: Buffer[] = await request.toArray();
      const {title, priority, authorization} = request.headers;
      received.push([title, priority, Buffer.concat(chunks).toString(), authorization]);
      response.end('{}');
    });
    const alerter = createAlerter({SOFA_NTFY_URL: URL_AND_TOKEN.SOFA_NTFY_URL});

    for (const alert of ALERTS) {
      alerter.notify(alert);
      await alerter.drain();
    }

    expect(received).toEqual([
      ['Login needed', 'high', 'openai', undefined],
      ['Workspace is waiting', 'default', 'taxes (life)', undefined],
      ['Workspace failed', 'high', 'taxes (life)', undefined],
      ['Workspace proposed', 'default', 'taxes (life)', undefined],
      ['Workspace stays asleep', 'default', 'taxes (life)', undefined],
      ['Mac for phones is away', 'default', 'A workspace waits for a phone or a build', undefined],
      ...['unplugged', 'needs USB debugging approval', 'quarantined after cleanup failed'].map(
        problem => [
          'Real Android phone unavailable',
          'default',
          `A workspace waits for the real Android phone (${problem})`,
          undefined,
        ],
      ),
      ['Prepared copy failed', 'default', 'life', undefined],
      ['Schedule paused', 'default', 'nightly (life)', undefined],
      ['Event rule paused', 'default', 'Fehler für Ada ✨ (life)', undefined],
    ]);
    expect(output).toBe('');
  });

  it('leaves out fields that an alert should not have, and control characters', async () => {
    const event = {
      kind: 'workspace_failed',
      workspaceName: 'ta\u001bx\r\nes\u0085',
      projectName: 'life',
      failureReason: 'secret content',
    } as const;

    for (const env of [{}, URL_AND_TOKEN]) {
      const alerter = createAlerter(env);
      alerter.notify(event);
      await alerter.drain();
    }

    expect(fetchMock.mock.lastCall?.[1]?.body).toBe('taxes (life)');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('secret content');
    expect(output).toContain('taxes (life)');
    expect(output).not.toContain('secret content');
  });

  it.each([400, 403, 429, 500])('logs the status %i, without reading the answer', async status => {
    const response = new Response(`No access to ${TOPIC}`, {status});
    const cancel = vi.spyOn(response.body ?? new ReadableStream(), 'cancel');
    fetchMock.mockResolvedValue(response);
    const alerter = createAlerter(URL_AND_TOKEN);

    alerter.notify(FAILED);
    await alerter.drain();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(logged()).toEqual([
      {
        level: 'warn',
        message: 'Alert refused',
        kind: 'workspace_failed',
        origin: 'https://ntfy.sh',
        status,
      },
    ]);
  });

  it('never logs the topic or the token of a request that fails', async () => {
    const secrets = `${URL_AND_TOKEN.SOFA_NTFY_URL} ${TOKEN}`;
    const cause = Object.assign(new Error(`connect ${secrets}`), {code: 'ECONNREFUSED'});
    fetchMock.mockRejectedValueOnce(new TypeError(`Failed to fetch ${secrets}`, {cause}));
    fetchMock.mockRejectedValueOnce(secrets);
    // Before it returns a promise
    fetchMock.mockImplementationOnce(() => {
      throw new TypeError(secrets);
    });
    const alerter = createAlerter(URL_AND_TOKEN);

    for (let count = 0; count < 3; count++) {
      expect(() => alerter.notify(FAILED)).not.toThrow();
      await alerter.drain();
    }

    const entry = {
      level: 'warn',
      message: 'Alert not sent',
      kind: 'workspace_failed',
      origin: 'https://ntfy.sh',
    };
    expect(logged()).toEqual([
      {...entry, errorName: 'TypeError', errorCode: 'ECONNREFUSED'},
      {...entry, errorName: 'unknown'},
      {...entry, errorName: 'TypeError'},
    ]);
    expect(output).not.toMatch(/secret/);
  });

  it('does not follow a redirect', async () => {
    const paths: Array<string | undefined> = [];
    await serveNtfy((request, response) => {
      paths.push(request.url);
      response.writeHead(307, {location: '/elsewhere'}).end();
    });
    const alerter = createAlerter(URL_AND_TOKEN);

    alerter.notify(FAILED);
    await alerter.drain();

    expect(paths).toEqual(['/']);
    expect(logged()).toMatchObject([{message: 'Alert not sent', errorName: 'TypeError'}]);
  });

  it('drops alerts while 32 are being sent', async () => {
    const answers: Array<() => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise(resolve => {
          answers.push(() => {
            resolve(new Response(null));
          });
        }),
    );
    const alerter = createAlerter(URL_AND_TOKEN);

    for (let count = 0; count < 33; count++) {
      alerter.notify(FAILED);
    }
    expect(fetchMock).toHaveBeenCalledTimes(32);
    expect(logged()).toEqual([
      {
        level: 'warn',
        message: 'Alert dropped, as too many are being sent',
        kind: 'workspace_failed',
      },
    ]);

    for (const answer of answers.splice(0)) {
      answer();
    }
    await alerter.drain();
    alerter.notify(FAILED);
    expect(fetchMock).toHaveBeenCalledTimes(33);
    answers[0]?.();
    await alerter.drain();
  });
});

describe('drain', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns at once without alerts to send, and leaves no timer', async () => {
    await createAlerter(URL_AND_TOKEN).drain();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for the alerts being sent, also those that come meanwhile', async () => {
    const alerter = createAlerter(URL_AND_TOKEN);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const onDrained = vi.fn<() => void>();

    alerter.notify(FAILED);
    const drained = alerter.drain().then(onDrained);
    alerter.notify(FAILED);
    first.resolve(new Response(null));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onDrained).not.toHaveBeenCalled();

    second.resolve(new Response(null));
    await drained;
    expect(vi.getTimerCount()).toBe(0);
    expect(output).toBe('');
  });

  it('aborts the requests that hang', async () => {
    hangFetch();
    const alerter = createAlerter(URL_AND_TOKEN);
    const onDrained = vi.fn<() => void>();

    alerter.notify(FAILED);
    const drained = alerter.drain(2_000).then(onDrained);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(onDrained).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await drained;

    expect(fetchMock.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
    expect(logged()).toMatchObject([{message: 'Alert not sent', errorName: 'AbortError'}]);
  });
});
