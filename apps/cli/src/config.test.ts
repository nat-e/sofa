import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {CliError} from './cli-error.ts';
import {cacheDir, configEnvironment, loadApiUrl, loadAttachConfig} from './config.ts';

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

it('returns the variables that change the config', () => {
  const env = {SOFA_SSH_PORT: '22', PATH: '/bin', SOFA_API_URL: 'http://a', SOFA_SSH_HOST: ''};

  expect(configEnvironment(env)).toEqual([
    ['SOFA_API_URL', 'http://a'],
    ['SOFA_SSH_PORT', '22'],
  ]);
});

describe('loadAttachConfig', () => {
  it('needs the API URL', async () => {
    const env = {XDG_CONFIG_HOME: configHome, SOFA_SSH_HOST: 'gateway.example'};

    await expect(loadAttachConfig(env)).rejects.toThrow(/^Set SOFA_API_URL/);
  });

  it.each([
    ['https://sofa.example.ts.net', 'sofa.example.ts.net'],
    ['http://localhost:8081/api', 'localhost'],
    ['http://127.0.0.1:8081', '127.0.0.1'],
    ['http://[fd00::1]:8081', 'fd00::1'],
  ])('finds the host in the API URL %s', async (url, host) => {
    expect(await loadAttachConfig({XDG_CONFIG_HOME: configHome, SOFA_API_URL: url})).toEqual({
      apiUrl: url,
      ssh: {host, port: 2222, user: 'sofa'},
    });
  });

  it('reads the config file, and prefers the environment', async () => {
    await writeConfig(
      JSON.stringify({
        apiUrl: 'https://sofa.example.ts.net',
        sshHost: 'gateway.example.ts.net',
        sshPort: 22,
        sshUser: 'nathan',
        sshIdentityFile: '~/.ssh/my key',
      }),
    );

    expect(await loadAttachConfig({XDG_CONFIG_HOME: configHome})).toEqual({
      apiUrl: 'https://sofa.example.ts.net',
      ssh: {
        host: 'gateway.example.ts.net',
        port: 22,
        user: 'nathan',
        identityFile: '~/.ssh/my key',
      },
    });
    expect(
      await loadAttachConfig({
        XDG_CONFIG_HOME: configHome,
        SOFA_API_URL: 'http://localhost:8081',
        SOFA_SSH_HOST: '[::1]',
        SOFA_SSH_PORT: '2022',
        SOFA_SSH_USER: '_sofa',
        SOFA_SSH_IDENTITY_FILE: '/keys/id',
      }),
    ).toEqual({
      apiUrl: 'http://localhost:8081',
      ssh: {host: '::1', port: 2022, user: '_sofa', identityFile: '/keys/id'},
    });
  });

  it.each([
    ['SOFA_SSH_HOST', '-oProxyCommand=id', 'sshHost'],
    ['SOFA_SSH_HOST', 'a b', 'sshHost'],
    ['SOFA_SSH_HOST', 'a;b', 'sshHost'],
    ['SOFA_SSH_HOST', 'root@a', 'sshHost'],
    ['SOFA_SSH_PORT', '0', 'sshPort'],
    ['SOFA_SSH_PORT', '65536', 'sshPort'],
    ['SOFA_SSH_PORT', '22.5', 'sshPort'],
    ['SOFA_SSH_PORT', 'ssh', 'sshPort'],
    ['SOFA_SSH_USER', '-l', 'sshUser'],
    ['SOFA_SSH_USER', 'Nathan', 'sshUser'],
    ['SOFA_SSH_USER', 'a'.repeat(33), 'sshUser'],
    ['SOFA_SSH_IDENTITY_FILE', '/a\nb', 'sshIdentityFile'],
  ])('rejects %s=%s', async (variable, value, setting) => {
    const env = {
      'XDG_CONFIG_HOME': configHome,
      'SOFA_API_URL': 'https://sofa.example',
      [variable]: value,
    };

    await expect(loadAttachConfig(env)).rejects.toThrow(CliError);
    await expect(loadAttachConfig(env)).rejects.toThrow(`${setting}: must be`);
  });

  it.each(['invalid', '[]', '{"sshPort": "a"}', '{"sshHost": 1}'])(
    'rejects the config file %s',
    async content => {
      await writeConfig(content);
      const env = {XDG_CONFIG_HOME: configHome, SOFA_API_URL: 'https://sofa.example'};

      await expect(loadAttachConfig(env)).rejects.toThrow(CliError);
    },
  );
});
