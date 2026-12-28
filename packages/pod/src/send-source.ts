import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import type {Stats} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {pipeline} from 'node:stream';
import {promisify} from 'node:util';
import {createGzip} from 'node:zlib';
import {
  ErrorEnvelopeSchema,
  MAX_BUILD_SOURCE_BYTES,
  MAX_COMMAND_ERROR_LENGTH,
  type PodCommandResult,
  RepoNameSchema,
} from '@sofa/contract';
import {parseJson} from './protocol.ts';

/** The time to send the files: less than the 2 minutes after which the API fails the build. */
const SEND_TIMEOUT_MS = 110_000;
/** The most bytes of the paths in a repo. */
const MAX_LIST_BYTES = 256 * 1024 * 1024;

const run = promisify(execFile);

/** An error thrown when the files of a repo cannot be sent. Its message is for the agent. */
class SourceError extends Error {
  override readonly name = 'SourceError';
}

interface SendSourceOptions {
  apiUrl: string;
  token: string;
  /** The folder with the repos of the workspace. */
  reposFolder: string;
  /** The most bytes to send, to change in tests. */
  maxBytes?: number;
}

/**
 * Sends the files of a repo for a build: those that Git tracks or would add, as they are now. An error is
 * part of the result.
 */
export async function sendSource(
  {buildId, repo}: {buildId: string; repo: string},
  {apiUrl, token, reposFolder, maxBytes = MAX_BUILD_SOURCE_BYTES}: SendSourceOptions,
): Promise<PodCommandResult> {
  try {
    const folder = join(reposFolder, RepoNameSchema.parse(repo));
    const paths = await listFiles(folder);
    if (paths.length === 0) {
      throw new SourceError(`The repo ${repo} has no files`);
    }
    // The reader of the last stream gets the error of any
    const archive = pipeline(packFiles(folder, paths), createGzip(), () => undefined);
    const url = `${apiUrl}/internal/builds/${encodeURIComponent(buildId)}/source`;
    await upload(url, token, limitBytes(archive, maxBytes));
    return {ok: true};
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    console.error('Could not send the files of a build', error);
    return {ok: false, error: toErrorText(error)};
  }
}

/** Sends a body to the control plane, without having all of it in memory. */
async function upload(url: string, token: string, body: AsyncIterable<Buffer>): Promise<void> {
  // Not in the call, as the types of browsers know neither such a body nor `duplex`
  const request = {
    method: 'POST',
    headers: {'authorization': `Bearer ${token}`, 'content-type': 'application/gzip'},
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: Node sends any async iterable
    body: body as unknown as ReadableStream,
    duplex: 'half',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  };
  let response: Response;
  try {
    response = await fetch(url, request);
  } catch (error) {
    // fetch hides the error of the body
    const cause = error instanceof Error ? error.cause : undefined;
    throw cause instanceof SourceError ? cause : error;
  }
  const answer = parseJson(await response.text());
  if (!response.ok) {
    const message = ErrorEnvelopeSchema.safeParse(answer).data?.error.message;
    throw new SourceError(message ?? `The control plane answered HTTP ${response.status}`);
  }
}

/** Returns the paths of the files and links that Git tracks or would add, and that are there. */
async function listFiles(folder: string): Promise<string[]> {
  if (!(await findStats(join(folder, '.git')))) {
    throw new SourceError('The workspace does not have this repo');
  }
  const {stdout} = await run(
    'git',
    [
      ...['-c', 'core.fsmonitor=false'],
      ...['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    ],
    {cwd: folder, maxBuffer: MAX_LIST_BYTES},
  );
  // Whether each folder is one, and not a link that can lead out of the repo
  const realFolders = new Map([['.', true]]);
  const isInRealFolder = async (path: string): Promise<boolean> => {
    const parent = dirname(path);
    const known = realFolders.get(parent);
    if (known !== undefined) {
      return known;
    }
    const isReal =
      (await isInRealFolder(parent)) &&
      (await findStats(join(folder, parent)))?.isDirectory() === true;
    realFolders.set(parent, isReal);
    return isReal;
  };

  const paths: string[] = [];
  // Git lists a file several times during a merge
  for (const path of new Set(stdout.split('\0'))) {
    if (path === '' || !(await isInRealFolder(path))) {
      continue;
    }
    const stats = await findStats(join(folder, path));
    // Not a repo in the repo, which is a folder, or a file that was deleted
    if (stats?.isFile() || stats?.isSymbolicLink()) {
      paths.push(path);
    }
  }
  return paths;
}

/** Returns what is at a path, without following a link, or null if there is nothing. */
async function findStats(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(`${error.code}`)
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Yields a tar archive of these files, with their times. Links stay links.
 *
 * @throws {SourceError} If a file cannot be read.
 */
async function* packFiles(folder: string, paths: readonly string[]): AsyncGenerator<Buffer> {
  const tar = spawn(
    'tar',
    ['--create', '--file=-', '--format=pax', '--no-recursion', '--null', '--files-from=-'],
    {cwd: folder, stdio: ['pipe', 'pipe', 'pipe']},
  );
  const closed = once(tar, 'close');
  // Handled below, if the loop gets that far
  closed.catch(() => undefined);
  let errorOutput = '';
  tar.stderr.setEncoding('utf8').on('data', chunk => {
    errorOutput = `${errorOutput}${chunk}`.slice(-1_000);
  });
  // It can end before it has read all, and then says why
  tar.stdin.on('error', () => undefined);
  tar.stdin.end(paths.map(path => `${path}\0`).join(''));
  try {
    yield* tar.stdout;
    const [exitCode] = await closed;
    // 1 when a file changed while it was read, as the agent can work meanwhile
    if (exitCode !== 0 && exitCode !== 1) {
      throw new SourceError(`Could not read the files: ${errorOutput.trim()}`);
    }
  } finally {
    tar.kill();
  }
}

/** Yields chunks until they have more than `maxBytes`. */
async function* limitBytes(
  chunks: AsyncIterable<Buffer>,
  maxBytes: number,
): AsyncGenerator<Buffer> {
  let byteCount = 0;
  for await (const chunk of chunks) {
    byteCount += chunk.length;
    if (byteCount > maxBytes) {
      const maxMegabytes = Math.floor(maxBytes / 1024 / 1024);
      throw new SourceError(
        `The files of the repo have more than ${maxMegabytes} MB, compressed. Make Git ignore those ` +
          'that the build does not need',
      );
    }
    yield chunk;
  }
}

/** Returns the message of an error on one line, short enough for the control plane. */
function toErrorText({message}: Error): string {
  const text = message
    .replaceAll(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_COMMAND_ERROR_LENGTH);
  return text || 'Unknown error';
}
