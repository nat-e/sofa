import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {buffer} from 'node:stream/consumers';
import {type SendSourceCommandResult, SendSourceCommandResultSchema} from '@sofa/contract';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {sendSource} from './send-source.ts';

const BUILD_ID = '0197f3a0-0000-7000-8000-000000000001';

let directory: string;
let repo: string;
let server: Server;
let apiUrl: string;
/** The requests that arrived in full, with their body. */
let requests: Array<{line: string; authorization?: string; body: Buffer}>;
let answer: {status: number; body: object};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-source-'));
  repo = join(directory, 'repos', 'app');
  // macOS would add its own files to the archive
  vi.stubEnv('COPYFILE_DISABLE', '1');
  vi.spyOn(console, 'error').mockReturnValue();
  write('src/main.ts', 'old');
  write('.gitignore', 'node_modules\n');
  git('init', '--quiet');
  git('add', '.');

  requests = [];
  answer = {status: 200, body: {ok: true}};
  server = createServer(async (request, response) => {
    const {method, url, headers} = request;
    const body = await buffer(request).catch(() => null);
    if (body) {
      requests.push({line: `${method} ${url}`, authorization: headers.authorization, body});
      response.writeHead(answer.status).end(JSON.stringify(answer.body));
    }
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  apiUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, {recursive: true});
});

function git(...args: string[]): void {
  execFileSync('git', args, {cwd: repo});
}

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), {recursive: true});
  writeFileSync(join(repo, path), content);
}

async function send(repoName = 'app', maxBytes?: number): Promise<SendSourceCommandResult> {
  const reposFolder = join(directory, 'repos');
  const result = await sendSource(
    {buildId: BUILD_ID, repo: repoName},
    {apiUrl, token: 'secret', reposFolder, maxBytes},
  );
  expect(SendSourceCommandResultSchema.parse(result)).toEqual(result);
  return result;
}

/** Unpacks the archive that was sent, and returns its folder. */
function unpack(): string {
  const folder = join(directory, 'unpacked');
  mkdirSync(folder);
  execFileSync('tar', ['-xzf', '-'], {cwd: folder, input: requests[0]?.body});
  return folder;
}

it('sends the files as they are now, but not those that Git ignores', async () => {
  write('src/main.ts', 'new');
  write('src/ünï côde.ts', 'untracked');
  write('-r', 'like an option');
  write('node_modules/a/index.js', 'ignored');
  write(`${'deep/'.repeat(40)}file.ts`, 'long path');
  utimesSync(join(repo, 'src/main.ts'), 1_700_000_000, 1_700_000_000);

  expect(await send()).toEqual({ok: true, source: 'sent'});

  expect(requests).toMatchObject([
    {line: `POST /internal/builds/${BUILD_ID}/source`, authorization: 'Bearer secret'},
  ]);
  const folder = unpack();
  expect(readdirSync(folder).toSorted()).toEqual(['-r', '.gitignore', 'deep', 'src']);
  expect(readFileSync(join(folder, 'src/main.ts'), 'utf8')).toBe('new');
  expect(statSync(join(folder, 'src/main.ts')).mtimeMs).toBe(1_700_000_000_000);
  expect(readdirSync(join(folder, 'src')).map(name => name.normalize())).toContain(
    'ünï côde.ts'.normalize(),
  );
  expect(readFileSync(join(folder, `${'deep/'.repeat(40)}file.ts`), 'utf8')).toBe('long path');
});

it('leaves out files that were deleted, and repos in the repo', async () => {
  rmSync(join(repo, 'src'), {recursive: true});
  write('other/file.ts', '');
  execFileSync('git', ['init', '--quiet'], {cwd: join(repo, 'other')});

  await send();

  expect(readdirSync(unpack())).toEqual(['.gitignore']);
});

it('sends links as links, and follows none out of the repo', async () => {
  const outside = join(directory, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'main.ts'), 'secret');
  symlinkSync(join(outside, 'main.ts'), join(repo, 'link.ts'));
  // Git still lists the file that was in this folder
  renameSync(join(repo, 'src'), join(directory, 'src'));
  symlinkSync(outside, join(repo, 'src'));

  await send();

  const folder = unpack();
  expect(readlinkSync(join(folder, 'link.ts'))).toBe(join(outside, 'main.ts'));
  expect(readlinkSync(join(folder, 'src'))).toBe(outside);
  const names = execFileSync('tar', ['-tzf', '-'], {input: requests[0]?.body, encoding: 'utf8'});
  expect(names).not.toContain('src/main.ts');
});

it('stops once there is too much to send', async () => {
  write('big', Array.from({length: 100_000}, () => Math.random()).join());

  expect(await send('app', 100_000)).toEqual({
    ok: false,
    error: expect.stringContaining('The files of the repo have more than 0 MB'),
  });
  expect(requests).toEqual([]);
});

it.each(['other', '../app', '..'])('refuses the repo %s', async name => {
  expect(await send(name)).toMatchObject({ok: false});
  expect(requests).toEqual([]);
});

it('says why the control plane refuses the files', async () => {
  answer = {status: 404, body: {error: {code: 'NOT_FOUND', message: 'No such build'}}};

  expect(await send()).toEqual({ok: false, error: 'No such build'});
});

it('says that the control plane does not answer', async () => {
  server.close();

  expect(await send()).toEqual({ok: false, error: 'fetch failed'});
});
