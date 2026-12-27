import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createArchive} from '../test/create-archive.ts';
import {updateSource} from './source.ts';

let directory: string;
/** The folder whose files go into the next archive. */
let repo: string;
let repoFolder: string;
let tree: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-mac-source-'));
  repo = join(directory, 'repo');
  mkdirSync(repo);
  repoFolder = join(directory, 'workspace', 'app');
  tree = join(repoFolder, 'tree');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

function write(folder: string, path: string, content = path): void {
  mkdirSync(dirname(join(folder, path)), {recursive: true});
  writeFileSync(join(folder, path), content);
}

function read(path: string): string {
  return readFileSync(join(tree, path), 'utf8');
}

/** Updates the tree with an archive, by default one of all that is in the repo. */
async function update(archive = createArchive(repo)): Promise<string> {
  const archivePath = join(directory, 'source.tar.gz');
  writeFileSync(archivePath, archive);
  const stagingFolder = join(directory, 'staging');
  rmSync(stagingFolder, {recursive: true, force: true});
  mkdirSync(stagingFolder);
  return updateSource({archivePath, repoFolder, stagingFolder});
}

it('has the files with their time and mode, in a Git repo without commits', async () => {
  write(repo, 'src/main.ts');
  write(repo, 'src/ünï côde.ts');
  write(repo, 'build.sh');
  chmodSync(join(repo, 'build.sh'), 0o755);
  symlinkSync('src/main.ts', join(repo, 'link.ts'));
  symlinkSync('../src', join(repo, 'src/self'));
  utimesSync(join(repo, 'src/main.ts'), 1_700_000_000, 1_700_000_000);
  // As under launchd
  vi.stubEnv('LANG', undefined);

  expect(await update()).toBe(tree);

  expect(read('src/main.ts')).toBe('src/main.ts');
  expect(read('src/ünï côde.ts')).toBe('src/ünï côde.ts');
  expect(statSync(join(tree, 'src/main.ts')).mtimeMs).toBe(1_700_000_000_000);
  expect(statSync(join(tree, 'build.sh')).mode & 0o111).not.toBe(0);
  expect(readlinkSync(join(tree, 'link.ts'))).toBe('src/main.ts');
  const git = (...args: string[]) =>
    execFileSync('git', args, {cwd: join(tree, 'src'), encoding: 'utf8'});
  expect(git('rev-parse', '--show-prefix').trim()).toBe('src/');
  expect(() => execFileSync('git', ['rev-parse', 'HEAD'], {cwd: tree, stdio: 'ignore'})).toThrow();
});

it('only writes what changed, deletes what is gone, and keeps what builds made', async () => {
  for (const path of ['same.ts', 'changed.ts', 'gone/a.ts', 'gone/deep/b.ts', 'shared/c.ts']) {
    write(repo, path);
    utimesSync(join(repo, path), 1_700_000_000, 1_700_000_000);
  }
  await update();
  const {ino} = statSync(join(tree, 'same.ts'));
  write(tree, 'Pods/pod.a', 'built');
  write(tree, 'shared/generated.ts', 'built');

  // As after another checkout, which changes all times
  utimesSync(join(repo, 'same.ts'), 1_800_000_000, 1_800_000_000);
  write(repo, 'changed.ts', 'CHANGED.ts');
  rmSync(join(repo, 'gone'), {recursive: true});
  rmSync(join(repo, 'shared'), {recursive: true});
  chmodSync(join(repo, 'same.ts'), 0o755);
  await update();

  const same = statSync(join(tree, 'same.ts'));
  expect(same.ino).toBe(ino);
  expect(same.mtimeMs).toBe(1_700_000_000_000);
  expect(same.mode & 0o111).not.toBe(0);
  expect(read('changed.ts')).toBe('CHANGED.ts');
  expect(existsSync(join(tree, 'gone'))).toBe(false);
  expect(existsSync(join(tree, 'shared/c.ts'))).toBe(false);
  expect(read('shared/generated.ts')).toBe('built');
  expect(read('Pods/pod.a')).toBe('built');
});

it('makes a changed file newer than what the last build made from the old one', async () => {
  write(repo, 'main.c', 'old');
  await update();
  write(tree, 'main.o', 'built');
  write(repo, 'main.c', 'new');
  // The agent changed it while the build ran
  utimesSync(join(repo, 'main.c'), 1_700_000_000, 1_700_000_000);

  await update();

  const [source, built] = ['main.c', 'main.o'].map(path => statSync(join(tree, path)).mtimeMs);
  expect(source).toBeGreaterThan(built ?? 0);
});

it('gives back a file that a build changed', async () => {
  write(repo, 'Podfile.lock', 'source');
  await update();
  write(tree, 'Podfile.lock', 'change');

  await update();

  expect(read('Podfile.lock')).toBe('source');
});

it('replaces a file by a folder, and the reverse', async () => {
  write(repo, 'a');
  write(repo, 'b/c');
  await update();
  write(tree, 'b/built');
  rmSync(join(repo, 'a'));
  rmSync(join(repo, 'b'), {recursive: true});
  write(repo, 'a/d');
  write(repo, 'b');

  await update();

  expect(read('a/d')).toBe('a/d');
  expect(read('b')).toBe('b');
});

it('writes and deletes nothing through a link that a build made', async () => {
  const outside = join(directory, 'outside');
  write(outside, 'main.ts', 'outside');
  write(outside, 'old.ts', 'outside');
  write(repo, 'src/main.ts');
  write(repo, 'src/old.ts');
  write(repo, 'lib/old.ts');
  await update();
  for (const name of ['src', 'lib']) {
    rmSync(join(tree, name), {recursive: true});
    symlinkSync(outside, join(tree, name));
  }
  rmSync(join(repo, 'src/old.ts'));
  rmSync(join(repo, 'lib'), {recursive: true});

  await update();

  expect(readFileSync(join(outside, 'main.ts'), 'utf8')).toBe('outside');
  expect(readFileSync(join(outside, 'old.ts'), 'utf8')).toBe('outside');
  expect(lstatSync(join(tree, 'src')).isDirectory()).toBe(true);
  expect(read('src/main.ts')).toBe('src/main.ts');
});

it('replaces a folder that nobody can write to', async () => {
  write(repo, 'a');
  await update();
  rmSync(join(tree, 'a'));
  write(tree, 'a/cache/file');
  chmodSync(join(tree, 'a/cache'), 0o500);

  await update();

  expect(read('a')).toBe('a');
});

describe('refuses, before any change,', () => {
  beforeEach(async () => {
    write(repo, 'main.ts', 'old');
    await update();
    write(repo, 'main.ts', 'new');
  });

  afterEach(() => {
    expect(read('main.ts')).toBe('old');
  });

  it.each([
    '/etc/passwd',
    '../passwd',
    '../../../passwd',
    'a/link',
    'src/../../passwd',
    'main.ts/../..',
    '..',
  ])('a link to %s', async target => {
    mkdirSync(join(repo, 'a'));
    symlinkSync('/tmp', join(repo, 'b'));
    rmSync(join(repo, 'b'));
    symlinkSync(target === 'a/link' ? '../../a' : target, join(repo, 'link'));

    await expect(update()).rejects.toThrow('The link link leads out of the repo');
  });

  it.each([
    '../evil.ts',
    'a/../../evil.ts',
    '/tmp/sofa-evil.ts',
    '.git/hooks/pre-push',
    './.GIT/config',
    './/.git/config',
  ])('the path %s', async path => {
    await expect(update(createArchive(repo, {names: {'main.ts': path}}))).rejects.toThrow(
      /leads out of the repo|\.git folder/,
    );
    expect(existsSync(join(directory, 'evil.ts'))).toBe(false);
  });

  it('a pipe', async () => {
    execFileSync('mkfifo', [join(repo, 'pipe')]);

    await expect(update()).rejects.toThrow('pipe is neither a file nor a link');
  });

  it('an archive that is cut', async () => {
    const archive = createArchive(repo);

    await expect(update(archive.subarray(0, archive.length / 2))).rejects.toThrow();
  });
});
