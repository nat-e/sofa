import {once} from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {PodProviderCredential} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ProviderTokenFollower} from './provider-tokens.ts';

type Answer = [status: number, body?: unknown, etag?: string];

const FIRST = '/internal/provider-tokens Bearer secret';
const WAIT = '/internal/provider-tokens?wait=1 Bearer secret';
const NOT_CONFIGURED: Answer = [
  503,
  {error: {code: 'PROVIDER_TOKENS_NOT_CONFIGURED', message: 'No key'}},
];

let home: string;
let folder: string;
let path: string;
let server: Server;
let url: string;
/** The requests so far, as their path, authorization and `If-None-Match`. */
let requests: string[];
/** The answers to the next requests. Later requests stay open. */
let answers: Answer[];
let open: ServerResponse[];
let stop: AbortController;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'sofa-tokens-'));
  folder = join(home, '.pi/agent');
  path = join(folder, 'auth.json');
  requests = [];
  answers = [];
  open = [];
  stop = new AbortController();
  vi.spyOn(console, 'error').mockReturnValue();
  server = createServer((request, response) => {
    const {url: requestPath, headers} = request;
    const known = headers['if-none-match'];
    requests.push([requestPath, headers.authorization, known].filter(Boolean).join(' '));
    open.push(response);
    answerNext();
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  stop.abort();
  server.close();
  server.closeAllConnections();
  vi.restoreAllMocks();
  rmSync(home, {recursive: true});
});

/** Answers the open request if there is an answer left. */
function answerNext(): void {
  const answer = open.length > 0 ? answers.shift() : undefined;
  if (answer) {
    const [status, body, etag] = answer;
    const headers = etag === undefined ? {} : {etag};
    const text = body === undefined ? undefined : JSON.stringify(body);
    open.shift()?.writeHead(status, headers).end(text);
  }
}

/** Gives an answer to the request that is open, or else to the next one. */
function give(...answer: Answer): void {
  answers.push(answer);
  answerNext();
}

function credential(access: string, refresh = ''): PodProviderCredential {
  return {type: 'oauth', access, refresh, expires: 1_800_000_000_000};
}

function createFollower(): ProviderTokenFollower {
  const retries = {minRetryMs: 20, maxRetryMs: 50};
  return new ProviderTokenFollower({
    ...retries,
    apiUrl: url,
    token: 'secret',
    home,
    signal: stop.signal,
  });
}

function readAuth(): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

describe('sync', () => {
  it('writes the tokens for this user only, and creates the folder', async () => {
    const providers = {anthropic: credential('a'), google: credential('g', '|one|one')};
    answers = [[200, {providers}, '"1"']];

    await createFollower().sync();

    expect(requests).toEqual([FIRST]);
    expect(readAuth()).toEqual(providers);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readdirSync(folder)).toEqual(['auth.json']);
  });

  it('keeps other providers, and removes logins that are gone', async () => {
    mkdirSync(folder, {recursive: true});
    const mistral = {type: 'api_key', key: 'mine'};
    writeFileSync(path, JSON.stringify({mistral, openai: credential('old'), google: {}}));
    answers = [[200, {providers: {anthropic: credential('a')}}, '"1"']];

    await createFollower().sync();

    expect(readAuth()).toEqual({mistral, anthropic: credential('a')});
  });

  it.each(['', '{"openai": ', '[]', 'null'])('replaces a file with %j', async text => {
    mkdirSync(folder, {recursive: true});
    writeFileSync(path, text);
    answers = [[200, {providers: {openai: credential('o')}}, '"1"']];

    await createFollower().sync();

    expect(readAuth()).toEqual({openai: credential('o')});
  });

  it('replaces the file in one step, and only if it changes', async () => {
    const answer: Answer = [200, {providers: {openai: credential('o')}}, '"1"'];
    answers = [answer, answer, [200, {providers: {}}, '"2"']];
    await createFollower().sync();
    const {ino} = statSync(path);

    await createFollower().sync();
    expect(statSync(path).ino).toBe(ino);

    await createFollower().sync();
    expect(statSync(path).ino).not.toBe(ino);
    expect(readAuth()).toEqual({});
  });

  it('asks once, whoever waits for it', async () => {
    const follower = createFollower();
    const syncs = [follower.sync(), follower.sync()];
    give(200, {providers: {}}, '"1"');

    await Promise.all(syncs);
    await follower.sync();

    expect(requests).toHaveLength(1);
  });

  it('leaves the file as it is when the control plane keeps no logins', async () => {
    mkdirSync(folder, {recursive: true});
    writeFileSync(path, '{"openai": 1}');
    answers = [NOT_CONFIGURED];
    const follower = createFollower();

    await follower.sync();
    await follower.sync();

    expect(requests).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe('{"openai": 1}');
  });

  it.each<[string, Answer]>([
    ['an error', [500]],
    ['an invalid answer', [200, {providers: {openai: {access: 'secret-access'}}}]],
  ])('tries twice after %s', async (_name, answer) => {
    answers = [answer, answer];

    const error = await createFollower()
      .sync()
      .catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('secret-access');
    expect(requests).toHaveLength(2);
    expect(existsSync(path)).toBe(false);
  });

  it('asks again at the next call after a failure', async () => {
    const follower = createFollower();
    answers = [[500], [500], [200, {providers: {openai: credential('o')}}, '"1"']];
    await expect(follower.sync()).rejects.toThrow('HTTP 500');

    await follower.sync();

    expect(requests).toEqual([FIRST, FIRST, FIRST]);
    expect(readAuth()).toEqual({openai: credential('o')});
  });

  it('does not try again with a token that is refused', async () => {
    answers = [[401]];

    await expect(createFollower().sync()).rejects.toThrow('HTTP 401');

    expect(requests).toHaveLength(1);
  });

  it('leaves no temporary file when it cannot replace the file', async () => {
    mkdirSync(join(path, 'folder'), {recursive: true});
    const answer: Answer = [200, {providers: {}}, '"1"'];
    answers = [answer, answer];

    await expect(createFollower().sync()).rejects.toThrow();

    expect(readdirSync(folder)).toEqual(['auth.json']);
  });
});

describe('follow', () => {
  it('writes each change, and says which tokens it has', async () => {
    answers = [[200, {providers: {openai: credential('1')}}, '"1"'], [304]];
    const following = createFollower().follow();
    await expect.poll(() => requests).toEqual([FIRST, `${WAIT} "1"`, `${WAIT} "1"`]);
    expect(readAuth()).toEqual({openai: credential('1')});

    give(200, {providers: {openai: credential('2')}}, '"2"');
    await expect.poll(() => readAuth()).toEqual({openai: credential('2')});
    give(200, {providers: {}}, '"3"');
    await expect.poll(() => readAuth()).toEqual({});
    give(401);

    await following;
    expect(requests.slice(3)).toEqual([`${WAIT} "2"`, `${WAIT} "3"`]);
  });

  it('goes on after a first sync that failed', async () => {
    answers = [[500], [500], [200, {providers: {openai: credential('1')}}, '"1"'], [401]];

    await createFollower().follow();

    expect(requests).toEqual([FIRST, FIRST, WAIT, `${WAIT} "1"`]);
    expect(readAuth()).toEqual({openai: credential('1')});
  });

  it('keeps the tokens while the control plane fails, and logs each failure once', async () => {
    const tokens = {providers: {openai: credential('1')}};
    answers = [
      ...[[200, tokens, '"1"'] satisfies Answer, NOT_CONFIGURED, NOT_CONFIGURED, NOT_CONFIGURED],
      ...[[502] satisfies Answer, [502] satisfies Answer, [304] satisfies Answer],
      [401],
    ];

    await createFollower().follow();

    expect(requests).toHaveLength(8);
    expect(readAuth()).toEqual(tokens.providers);
    expect(vi.mocked(console.error).mock.calls.map(([message]) => message)).toEqual([
      'Could not follow the provider tokens',
      'Could not follow the provider tokens',
      'Stopped following the provider tokens',
    ]);
  });

  it('stops at once when it is told to', async () => {
    answers = [[200, {providers: {}}, '"1"']];
    const following = createFollower().follow();
    await expect.poll(() => requests).toHaveLength(2);

    stop.abort();

    await following;
    expect(console.error).not.toHaveBeenCalled();
  });
});
