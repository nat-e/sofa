import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, vi} from 'vitest';
import {spawnSelf} from './src/self-spawn.ts';

// Tests never start a detached process, which here would be another Vitest
vi.mock(import('./src/self-spawn.ts'), async importOriginal => ({
  ...(await importOriginal()),
  spawnSelf: vi.fn<typeof spawnSelf>(),
}));

let cacheHome: string;

// Nor do they touch the user's cache. Not stubbed, as tests that unstub their variables would undo it
beforeEach(async () => {
  cacheHome = await mkdtemp(join(tmpdir(), 'sofa-cache-'));
  process.env.XDG_CACHE_HOME = cacheHome;
  vi.mocked(spawnSelf).mockReset();
});

afterEach(() => rm(cacheHome, {recursive: true, force: true}));
