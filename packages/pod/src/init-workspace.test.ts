import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fakeCommand} from '../test/fake-command.ts';
import {initWorkspace} from './init-workspace.ts';
import {removeTree} from './remove-tree.ts';

let directory: string;
let volume: string;
let prepared: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-init-'));
  volume = join(directory, 'volume');
  prepared = join(directory, 'prepared');
  mkdirSync(volume);
  write('prepared/repos/app/README', 'prepared');
  write('prepared/services/db/data', 'seeded');
  write('prepared/home/.local/state/sofa/started');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTree(directory);
});

function write(path: string, content = ''): void {
  mkdirSync(dirname(join(directory, path)), {recursive: true});
  writeFileSync(join(directory, path), content);
}

/** Writes a file into a folder that nobody can write to. */
function writeReadOnly(folder: string): void {
  write(`${folder}/mod/file`);
  chmodSync(join(directory, folder, 'mod'), 0o555);
  chmodSync(join(directory, folder), 0o555);
}

function init(mode: 'workspace' | 'prepare'): Promise<void> {
  const folders = ['home', 'repos', 'services/db'].map(folder => join(volume, folder));
  const runtimeFolders = [join(directory, 'runtime/db/0')];
  return initWorkspace({mode, volume, prepared, folders, runtimeFolders});
}

function read(path: string): string | null {
  const file = join(volume, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** Returns the names of the markers in the volume. */
function markers(): string[] {
  return readdirSync(volume).filter(name => name.startsWith('.sofa-'));
}

/** Makes the next clones stop after `cp` has begun, as when the container is killed. */
function breakCopies(): void {
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  fakeCommand(bin, 'cp', `mkdir -p '${volume}/repos/half' && exit 1`);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
}

describe('a workspace', () => {
  it('gets the prepared copy, and says so', async () => {
    await init('workspace');

    expect(read('repos/app/README')).toBe('prepared');
    expect(read('services/db/data')).toBe('seeded');
    expect(read('home/.local/state/sofa/started')).toBeNull();
    expect(markers()).toEqual(['.sofa-from-prepared', '.sofa-initialized']);
  });

  it('only gets its folders without a copy, and never a copy later', async () => {
    await initWorkspace({
      mode: 'workspace',
      volume,
      folders: [join(volume, 'repos'), join(volume, 'services/db')],
      runtimeFolders: [],
    });
    expect(readdirSync(volume).toSorted()).toEqual(['.sofa-initialized', 'repos', 'services']);
    // Its database would not survive a mix of both
    write('volume/services/db/other', 'mine');

    await init('workspace');

    expect(readdirSync(join(volume, 'services/db'))).toEqual(['other']);
    expect(markers()).toEqual(['.sofa-initialized']);
  });

  it('keeps files outside of its folders when there is no copy', async () => {
    write('volume/pgdata/base', 'mine');

    await initWorkspace({
      mode: 'workspace',
      volume,
      folders: [join(volume, 'repos')],
      runtimeFolders: [],
    });

    expect(read('pgdata/base')).toBe('mine');
    expect(markers()).toEqual(['.sofa-initialized']);
  });

  it('starts over without a copy when a clone stopped halfway and its copy is gone', async () => {
    write('volume/.sofa-cloning');
    write('volume/services/db/data', 'half');

    await initWorkspace({mode: 'workspace', volume, folders: [], runtimeFolders: []});

    expect(readdirSync(volume)).toEqual(['.sofa-initialized']);
  });

  it('keeps its files when it starts again', async () => {
    await init('workspace');
    write('volume/repos/app/README', 'mine');
    await removeTree(join(volume, '.sofa-from-prepared'));
    await removeTree(join(volume, 'services/db'));

    await init('workspace');

    expect(read('repos/app/README')).toBe('mine');
    expect(read('services/db/data')).toBeNull();
    expect(existsSync(join(volume, 'services/db'))).toBe(true);
    expect(markers()).toEqual(['.sofa-initialized']);
  });

  it.each(['repos/app/README', 'home/.zshrc'])(
    'keeps its files if it is older than the markers, and has %s',
    async path => {
      write(`volume/${path}`, 'mine');

      await init('workspace');

      expect(read(path)).toBe('mine');
      expect(read('services/db/data')).toBeNull();
      expect(markers()).toEqual(['.sofa-initialized']);
    },
  );

  it('gets the copy if it never started, instead of what its services left', async () => {
    mkdirSync(join(volume, 'repos'));
    mkdirSync(join(volume, 'home'));
    write('volume/services/db/old', 'empty database');

    await init('workspace');

    expect(readdirSync(join(volume, 'services/db'))).toEqual(['data']);
  });

  it('starts over when a clone stopped halfway', async () => {
    const path = process.env.PATH;
    breakCopies();
    await expect(init('workspace')).rejects.toThrow();
    expect(markers()).toEqual(['.sofa-cloning']);
    expect(existsSync(join(volume, 'repos/half'))).toBe(true);

    vi.stubEnv('PATH', path);
    writeReadOnly('volume/home/go');
    await init('workspace');

    expect(existsSync(join(volume, 'repos/half'))).toBe(false);
    expect(existsSync(join(volume, 'home/go'))).toBe(false);
    expect(read('repos/app/README')).toBe('prepared');
    expect(markers()).toEqual(['.sofa-from-prepared', '.sofa-initialized']);
  });

  it('starts over when the deletion of a half clone stopped halfway', async () => {
    // The marker is all that says that these are not the files of the user
    write('volume/.sofa-cloning');
    write('volume/repos/app/README', 'half');
    write('volume/repos/app/partial', 'half');
    write('volume/.sofa-from-prepared');

    await init('workspace');

    expect(readdirSync(join(volume, 'repos/app'))).toEqual(['README']);
    expect(read('repos/app/README')).toBe('prepared');
    expect(markers()).toEqual(['.sofa-from-prepared', '.sofa-initialized']);
  });
});

describe('a prepare', () => {
  it('starts from the previous copy, whatever an earlier attempt left', async () => {
    write('volume/.sofa-initialized');
    write('volume/repos/other/file');
    writeReadOnly('volume/home/go');

    await init('prepare');

    expect(readdirSync(volume).toSorted()).toEqual(['home', 'repos', 'services']);
    expect(readdirSync(join(volume, 'repos'))).toEqual(['app']);
    expect(existsSync(join(volume, 'home/go'))).toBe(false);
    expect(read('services/db/data')).toBe('seeded');
  });

  it('starts from nothing without one', async () => {
    write('volume/repos/app/README', 'old');

    await initWorkspace({
      mode: 'prepare',
      volume,
      folders: [join(volume, 'repos')],
      runtimeFolders: [],
    });

    expect(readdirSync(volume)).toEqual(['repos']);
    expect(readdirSync(join(volume, 'repos'))).toEqual([]);
  });
});

it.each(['workspace', 'prepare'] as const)(
  'gives the services of a %s folders that s6-overlay accepts',
  async mode => {
    const runtimeFolder = join(directory, 'runtime/db/0');
    mkdirSync(runtimeFolder, {recursive: true});
    chmodSync(runtimeFolder, 0o2775);

    await init(mode);

    expect(statSync(runtimeFolder).mode & 0o7777).toBe(0o755);
  },
);
