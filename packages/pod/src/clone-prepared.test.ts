import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join} from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {readTree} from '../test/read-tree.ts';
import {clonePrepared} from './clone-prepared.ts';
import {removeTree} from './remove-tree.ts';

const LONG_AGO = new Date('2020-01-02T03:04:05.000Z');

let directory: string;
let source: string;
let target: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-clone-'));
  source = join(directory, 'source');
  target = join(directory, 'target');
  mkdirSync(source);
  mkdirSync(target);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTree(directory);
});

function write(path: string, content = path): void {
  mkdirSync(dirname(join(source, path)), {recursive: true});
  writeFileSync(join(source, path), content);
}

/** Makes everything in the source old, the deepest entries first. */
function makeOld(): void {
  const touch = ['touch', '-h', '-t', '202001020304.05', '{}', '+'];
  execFileSync('find', [source, '-depth', '-exec', ...touch], {env: {...process.env, TZ: 'UTC'}});
}

it('clones files, links, modes and times at any depth', async () => {
  for (let index = 0; index < 40; index++) {
    write(`repos/app/node_modules/.pnpm/package-${index}/lib/index.js`);
    write(`repos/app/src/${index}.ts`);
    write(`services/db/base/${index}`);
  }
  write('repos/app/a/b/c/d/e/f/deep');
  write('home/.cache/go/pkg/mod/example@v1/go.mod');
  write('home/-t');
  write('home/ with spaces\nand lines ');
  mkdirSync(join(source, 'home/empty'));
  symlinkSync('../src/0.ts', join(source, 'repos/app/node_modules/link'));
  symlinkSync('node_modules', join(source, 'repos/app/modules'));
  symlinkSync('/missing', join(source, 'home/dangling'));
  chmodSync(join(source, 'repos/app/src/0.ts'), 0o755);
  chmodSync(join(source, 'services/db'), 0o700);
  chmodSync(join(source, 'services/db/base/0'), 0o600);
  makeOld();
  // One is split between processes, and the other is not
  chmodSync(join(source, 'repos/app/src'), 0o555);
  chmodSync(join(source, 'home/.cache/go/pkg/mod/example@v1'), 0o555);
  const expected = readTree(source);
  expect(expected['repos/app/src']).toEqual({mode: '555', mtime: LONG_AGO.toISOString()});

  await clonePrepared(source, target);

  expect(readTree(target)).toEqual(expected);
  expect(readTree(source)).toEqual(expected);
});

it('leaves out what belongs to one workspace, and nothing else', async () => {
  for (const name of ['initialized', 'cloning', 'from-prepared']) {
    write(`.sofa-${name}`);
    // Not at the top, so it is a file of the project
    write(`repos/app/.sofa-${name}`);
  }
  write('home/.local/state/sofa/started');
  write('home/.local/state/sofa/other');
  write('home/.local/state/other/started');
  utimesSync(join(source, 'home/.local/state/sofa'), LONG_AGO, LONG_AGO);

  await clonePrepared(source, target);

  const files = Object.keys(readTree(target)).filter(path => existsSync(join(target, path)));
  expect(files).toEqual(
    Object.keys(readTree(source)).filter(
      path => !/^\.sofa-/.test(path) && path !== 'home/.local/state/sofa/started',
    ),
  );
  expect(readTree(target)['home/.local/state/sofa']).toEqual(
    readTree(source)['home/.local/state/sofa'],
  );
});

it('leaves out sockets and FIFOs', async () => {
  write('services/db/data');
  const server = createServer();
  server.listen(join(source, 'services/db/s'));
  await once(server, 'listening');
  execFileSync('mkfifo', [join(source, 'services/pipe')]);

  await clonePrepared(source, target);
  server.close();

  expect(Object.keys(readTree(target))).toEqual(['services', 'services/db', 'services/db/data']);
});

it('works for an empty copy, and keeps what the volume has', async () => {
  writeFileSync(join(target, '.sofa-cloning'), '');

  await clonePrepared(source, target);

  expect(Object.keys(readTree(target))).toEqual(['.sofa-cloning']);
});

it('copies with several processes at the same time, and never one for each file', async () => {
  for (let folder = 0; folder < 10; folder++) {
    for (let index = 0; index < 64; index++) {
      write(`repos/app/${folder}/${index}`);
    }
  }
  const bin = join(directory, 'bin');
  const log = join(directory, 'log');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'cp'),
    `#!/bin/sh\necho start >> '${log}'\n/bin/cp "$@"\nsleep 0.05\necho end >> '${log}'\n`,
  );
  chmodSync(join(bin, 'cp'), 0o755);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);

  await clonePrepared(source, target);

  let runningCount = 0;
  let maxCount = 0;
  let processCount = 0;
  for (const event of readFileSync(log, 'utf8').trimEnd().split('\n')) {
    runningCount += event === 'start' ? 1 : -1;
    processCount += event === 'start' ? 1 : 0;
    maxCount = Math.max(maxCount, runningCount);
  }
  expect(maxCount).toBeGreaterThan(1);
  expect(maxCount).toBeLessThanOrEqual(8);
  expect(processCount).toBe(40);
  expect(Object.keys(readTree(target))).toHaveLength(2 + 10 * 65);
});

it('fails when a file cannot be copied', async () => {
  write('home/secret');
  chmodSync(join(source, 'home/secret'), 0);

  await expect(clonePrepared(source, target)).rejects.toThrow('secret');
});
