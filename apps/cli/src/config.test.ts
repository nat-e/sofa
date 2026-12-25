import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {CliError} from './cli-error.ts';
import {cacheDir, loadApiUrl} from './config.ts';

let configHome: string;

beforeEach(async () => {
  configHome = await mkdtemp(join(tmpdir(), 'sofa-'));
  await mkdir(join(configHome, 'sofa'));
});

afterEach(() => rm(configHome, {recursive: true}));

function writeConfig(content: string): Promise<void> {
  return writeFile(join(configHome, 'sofa', 'config.json'), content);
}

it('reads the config file', async () => {
  await writeConfig('{"apiUrl": "https://sofa.example.ts.net", "addedLater": true}');

  expect(await loadApiUrl({XDG_CONFIG_HOME: configHome})).toBe('https://sofa.example.ts.net');
});

it('prefers SOFA_API_URL, even to an invalid config file', async () => {
  await writeConfig('invalid');
  const env = {XDG_CONFIG_HOME: configHome, SOFA_API_URL: 'http://localhost:8081'};

  expect(await loadApiUrl(env)).toBe('http://localhost:8081');
});

it.each([
  ['https://sofa.example/', 'https://sofa.example'],
  ['https://sofa.example//', 'https://sofa.example'],
  ['https://sofa.example/api/', 'https://sofa.example/api'],
])('strips the trailing slashes of %s', async (url, expected) => {
  expect(await loadApiUrl({SOFA_API_URL: url})).toBe(expected);
});

it.each(['sofa.example', 'localhost:8081', 'ftp://sofa.example', 'https://'])(
  'rejects %s, which is not an HTTP URL',
  async url => {
    await expect(loadApiUrl({SOFA_API_URL: url})).rejects.toThrow(CliError);
  },
);

it('explains how to set the URL when it is missing', async () => {
  await expect(loadApiUrl({XDG_CONFIG_HOME: configHome})).rejects.toThrow(/^Set SOFA_API_URL/);
});

it.each(['invalid', '{}', '{"apiUrl": 1}'])('rejects the config file %s', async content => {
  await writeConfig(content);

  await expect(loadApiUrl({XDG_CONFIG_HOME: configHome})).rejects.toThrow(
    /config\.json is invalid/,
  );
});

it.each([
  [{XDG_CACHE_HOME: '/cache'}, '/cache/sofa'],
  [{XDG_CACHE_HOME: ''}, join(homedir(), '.cache', 'sofa')],
  [{}, join(homedir(), '.cache', 'sofa')],
])('keeps the cache of %j in %s', (env, expected) => {
  expect(cacheDir(env)).toBe(expected);
});
