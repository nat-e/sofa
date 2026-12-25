import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FakeAgent} from '../test/fake-agent.ts';
import {runGh} from './gh.ts';

let directory: string;
let repo: string;
let agent: FakeAgent;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-gh-'));
  repo = join(directory, 'repo');
  mkdirSync(repo);
  mkdirSync(join(directory, 'home'));
  agent = new FakeAgent();
  agent.give();
  await agent.listen(join(directory, 'agent.sock'));
  fakeGh(`printf '%s\\n' "$GH_TOKEN" "$@" > '${join(directory, 'gh.log')}'`);
});

afterEach(() => {
  agent.close();
  rmSync(directory, {recursive: true});
});

/** Makes `gh` a shell script. */
function fakeGh(script: string): void {
  writeFileSync(join(directory, 'gh'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(directory, 'gh'), 0o755);
}

function setOrigin(url: string): void {
  execFileSync('git', ['init', '--quiet'], {cwd: repo});
  execFileSync('git', ['remote', 'add', 'origin', url], {cwd: repo});
}

function options(args: string[], env: NodeJS.ProcessEnv = {}) {
  return {
    args,
    env: {
      PATH: process.env.PATH,
      HOME: join(directory, 'home'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CEILING_DIRECTORIES: directory,
      ...env,
    },
    cwd: repo,
    socketPath: join(directory, 'agent.sock'),
    ghPath: join(directory, 'gh'),
  };
}

/** Runs the wrapper, and returns the token and the arguments that `gh` got. */
async function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  expect(await runGh(options(args, env))).toBe(0);
  return readFileSync(join(directory, 'gh.log'), 'utf8').split('\n').slice(0, -1);
}

/** Returns what the wrapper asked `sofa-agent` for. */
async function target(args: string[], env: NodeJS.ProcessEnv = {}): Promise<unknown> {
  await run(args, env);
  expect(agent.messages).toHaveLength(1);
  return agent.messages[0];
}

function request(path?: string, host = 'github.com') {
  return {type: 'git-credential', host, ...(path === undefined ? {} : {path})};
}

it('gives gh the token and its arguments, and writes no file', async () => {
  expect(await run(['pr', 'create', '--title', 'a "b" $c;'])).toEqual([
    'ghs_secret',
    ...['pr', 'create', '--title', 'a "b" $c;'],
  ]);

  expect(readdirSync(directory).sort()).toEqual(['agent.sock', 'gh', 'gh.log', 'home', 'repo']);
  expect(readdirSync(join(directory, 'home'))).toEqual([]);
  expect(readdirSync(repo)).toEqual([]);
});

describe('without a token', () => {
  it.each([
    [[]],
    [['help']],
    [['help', 'pr']],
    [['version']],
    [['--version']],
    [['--help']],
    [['pr', 'create', '--help']],
    [['pr', '-h']],
    [['repo', 'view', '-h']],
    [['repo', 'create', '--help']],
  ])('runs gh %j', async args => {
    expect(await run(args)).toEqual(['', ...args]);
    expect(agent.messages).toEqual([]);
  });

  it.each([
    [{GH_TOKEN: 'mine'}, 'mine'],
    [{GITHUB_TOKEN: 'mine'}, ''],
  ])('uses the one in %j', async (env, token) => {
    expect(await run(['pr', 'list'], env)).toEqual([token, 'pr', 'list']);
    expect(agent.messages).toEqual([]);
  });

  it.each([
    [['-v'], {}],
    [['pr', 'list', '-v'], {}],
    [['pr', 'version'], {}],
    [['auth', 'status', '-h', 'github.com'], {}],
    [['config', 'get', '-h', 'github.com', 'editor'], {}],
    [['repo', 'create', 'a', '-h', 'https://a.example'], {}],
    [['repo', 'new', 'a', '-h', 'https://a.example'], {}],
    [['repo', 'edit', '-h', 'https://a.example'], {}],
    [['alias', 'set', '--', '--help'], {}],
    [['pr', 'list'], {GH_TOKEN: '', GITHUB_TOKEN: ''}],
  ])('does not run gh %j with %j', async (args, env) => {
    expect((await run(args, env))[0]).toBe('ghs_secret');
  });
});

describe('the repo', () => {
  it.each([
    [['-R', 'a/b']],
    [['--repo', 'a/b']],
    [['--repo=a/b']],
    [['-Ra/b']],
    [['-R', 'c/d', '--repo', 'a/b']],
    [['-R', 'github.com/a/b']],
    [['-R', 'https://github.com/a/b']],
    [['-R', 'https://github.com/a/b/']],
    [['-R', 'git@github.com:a/b']],
    [['-R', 'ssh://git@github.com/a/b']],
    [['-R', 'ssh://git@github.com:22/a/b']],
  ])('is the one of %j', async args => {
    setOrigin('https://github.com/c/d.git');

    expect(await target(['pr', 'list', ...args], {GH_REPO: 'e/f'})).toEqual(request('a/b'));
  });

  it.each([
    [['pr', 'list'], 'e/f'],
    [['pr', 'list', '--', '-R', 'a/b'], 'e/f'],
    [['pr', 'list', '-R'], 'e/f'],
    [['pr', 'list', '-R', 'invalid'], undefined],
  ])('is the one of GH_REPO or none for %j', async (args, path) => {
    setOrigin('https://github.com/c/d.git');

    expect(await target(args, {GH_REPO: 'e/f'})).toEqual(request(path));
  });

  it.each([
    ['https://github.com/c/d.git', 'c/d.git'],
    ['https://user@github.com/c/d', 'c/d'],
    ['https://GitHub.com/c/d', 'c/d'],
    ['git@github.com:c/d.git', 'c/d.git'],
    ['ssh://git@github.com/c/d.git', 'c/d.git'],
    ['https://gitlab.com/c/d.git', undefined],
    ['git@gitlab.com:c/d.git', undefined],
    ['https://github.com/c', undefined],
    ['/srv/git/d', undefined],
  ])('is the one of the origin %s', async (url, path) => {
    setOrigin(url);

    expect(await target(['pr', 'list'])).toEqual({
      ...request(path),
      host: expect.stringMatching(/^github\.com$/i),
    });
  });

  it('is the one that the environment of gh names', async () => {
    setOrigin('https://github.com/c/d.git');
    const other = join(directory, 'other.git');
    execFileSync('git', ['init', '--quiet', '--bare', other]);
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/a/b.git'], {cwd: other});

    expect(await target(['pr', 'list'], {GIT_DIR: other})).toEqual(request('a/b.git'));
  });

  it('is none outside a repo', async () => {
    expect(await target(['repo', 'list'])).toEqual(request());
  });

  it.each([
    [['-R', 'ghe.io/a/b'], {}, 'a/b', 'ghe.io'],
    [['-R', 'https://ghe.io/a/b'], {}, 'a/b', 'ghe.io'],
    [['-R', 'a/b'], {GH_HOST: 'ghe.io'}, 'a/b', 'ghe.io'],
    [['-R', 'github.com/a/b'], {GH_HOST: 'ghe.io'}, 'a/b', 'github.com'],
    [[], {GH_REPO: 'ghe.io/a/b'}, 'a/b', 'ghe.io'],
    [[], {GH_HOST: 'ghe.io'}, undefined, 'ghe.io'],
  ])('can be on another host with %j and %j', async (args, env, path, host) => {
    setOrigin('https://github.com/c/d.git');

    expect(await target(['pr', 'list', ...args], env)).toEqual(request(path, host));
  });
});

describe('the end', () => {
  it('has the exit code of gh', async () => {
    fakeGh('exit 4');

    expect(await runGh(options(['pr', 'list']))).toBe(4);
  });

  it('has the signal that ended gh', async () => {
    fakeGh('kill -TERM $$');

    expect(await runGh(options(['pr', 'list']))).toBe(143);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('passes %s to gh', async (signal, code) => {
    fakeGh('echo started; exec sleep 30');
    const script = join(directory, 'wrapper.ts');
    writeFileSync(
      script,
      `import {runGh} from ${JSON.stringify(join(import.meta.dirname, 'gh.ts'))};
       process.exitCode = await runGh(${JSON.stringify(options(['pr', 'list']))});`,
    );
    const wrapper = spawn(process.execPath, [script], {stdio: ['ignore', 'pipe', 'inherit']});
    await once(wrapper.stdout, 'data');

    wrapper.kill(signal);

    expect(await once(wrapper, 'close')).toEqual([code, null]);
  });

  it('does not run gh when there is no token', async () => {
    agent.refuse('The project has no access to nat-e/klabs');

    await expect(runGh(options(['pr', 'list']))).rejects.toThrow(
      'The project has no access to nat-e/klabs',
    );
    expect(existsSync(join(directory, 'gh.log'))).toBe(false);
  });

  it('fails when gh is missing', async () => {
    rmSync(join(directory, 'gh'));

    await expect(runGh(options(['pr', 'list']))).rejects.toThrow('ENOENT');
  });
});
