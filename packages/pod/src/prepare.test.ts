import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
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
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {json} from 'node:stream/consumers';
import type {PrepareConfig} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fakeCommand, stubPath} from '../test/fake-command.ts';
import {type PreparePaths, runPrepare} from './prepare.ts';
import {removeTree} from './remove-tree.ts';
import {CommandRunner} from './run-command.ts';

/** Text that a shell or Kubernetes could expand. */
const TRICKY = 'a "b" \'c\' `d` $(HOME) $HOME $$ \\\n  é';

let directory: string;
let paths: PreparePaths;
let origin: string;
let server: Server;
/** The config that the control plane gives. */
let config: PrepareConfig;
/** The requests for credentials so far. */
let requests: unknown[];
let runner: CommandRunner;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-prep-'));
  paths = {
    volume: join(directory, 'volume'),
    tmp: join(directory, 'tmp'),
    socket: join(directory, 'agent.sock'),
  };
  mkdirSync(join(paths.volume, 'home'), {recursive: true});
  mkdirSync(paths.tmp);
  // Not the Git config, hooks and profile of the user who runs the tests
  vi.stubEnv('HOME', join(paths.volume, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  origin = join(directory, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '--initial-branch=trunk');
  writeFileSync(join(origin, '.gitignore'), 'target\n');
  commit('README', 'first');

  requests = [];
  server = createServer(async (request, response) => {
    const {method, url, headers} = request;
    if (url === '/internal/config') {
      expect(headers.authorization).toBe('Bearer prepare-token');
      response.end(JSON.stringify(config));
      return;
    }
    requests.push({method, url, authorization: headers.authorization, body: await json(request)});
    const credential = {
      username: 'x-access-token',
      password: 'ghs_secret',
      expiresAt: '2100-01-01T00:00:00Z',
    };
    response.end(JSON.stringify(credential));
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  runner = new CommandRunner();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
  await removeTree(directory);
});

function git(path: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  return execFileSync('git', [...identity, ...args], {cwd: path, encoding: 'utf8'}).trim();
}

/** Commits a file to the origin. */
function commit(name: string, content: string): void {
  writeFileSync(join(origin, name), content);
  git(origin, 'add', '--all');
  git(origin, 'commit', '--quiet', `--message=${name}`);
}

function repo(name = 'app'): PrepareConfig['repos'][number] {
  return {name, url: `file://${origin}`, defaultBranch: 'trunk'};
}

/** Runs a prepare like its pod does, and returns its exit code. */
async function prepare(fields: Partial<PrepareConfig> = {}): Promise<number> {
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  vi.stubEnv('SOFA_API_INTERNAL_URL', `http://localhost:${port}`);
  vi.stubEnv('SOFA_PREPARE_TOKEN', 'prepare-token');
  config = {repos: [repo()], setupCommand: null, devTools: [], environment: {}, ...fields};
  return runPrepare(paths, runner);
}

function read(path: string): string | null {
  const file = join(paths.volume, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** Returns the shell command that prints the answer of the credential socket to a request. */
function askForCredential(request: Record<string, unknown>): string {
  const script = `
    const socket = require('node:net').connect(process.argv[1]);
    socket.setTimeout(5000, () => process.exit(9));
    socket.write(process.argv[2] + '\\n');
    socket.once('data', data => { process.stdout.write(data); socket.end(); });`;
  return `'${process.execPath}' -e "${script.replaceAll('\n', ' ')}" '${paths.socket}' '${JSON.stringify(request)}'`;
}

const REQUEST = {type: 'git-credential', host: 'github.com', path: 'nat-e/app.git'};
const RECORDED_REQUEST = {
  method: 'POST',
  url: '/internal/git-credential',
  authorization: 'Bearer prepare-token',
  body: {host: 'github.com', path: 'nat-e/app.git'},
};

describe('the repos', () => {
  it('are checked out on their default branch', async () => {
    expect(await prepare({repos: [repo(), repo('docs')]})).toBe(0);

    for (const name of ['app', 'docs']) {
      const path = join(paths.volume, 'repos', name);
      expect(git(path, 'branch', '--show-current')).toBe('trunk');
      expect(git(path, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'HEAD'));
    }
  });

  it('are updated in place, with the files that Git ignores', async () => {
    await prepare({setupCommand: 'mkdir target && echo built > target/binary; echo mine > README'});
    commit('README', 'second');
    git(origin, 'checkout', '--quiet', '-b', 'next');

    const next = {...repo(), defaultBranch: 'next'};
    expect(await prepare({repos: [next]})).toBe(0);

    expect(read('repos/app/README')).toBe('second');
    expect(read('repos/app/target/binary')).toBe('built\n');
    expect(git(join(paths.volume, 'repos/app'), 'branch', '--show-current')).toBe('next');
    expect(git(join(paths.volume, 'repos/app'), 'status', '--porcelain')).toBe('');
  });

  it('are deleted once the project no longer has them, even if they are read-only', async () => {
    await prepare({repos: [repo(), repo('old')]});
    const old = join(paths.volume, 'repos/old');
    mkdirSync(join(old, 'vendor/mod'), {recursive: true});
    writeFileSync(join(old, 'vendor/mod/file'), '');
    chmodSync(join(old, 'vendor/mod'), 0o555);
    chmodSync(join(old, 'vendor'), 0o555);
    // Not a repo, but where a service has a mount
    mkdirSync(join(paths.volume, 'repos/catalog'));

    expect(await prepare()).toBe(0);

    expect(readdirSync(join(paths.volume, 'repos')).toSorted()).toEqual(['app', 'catalog']);
  });

  it('fail the prepare when they cannot be fetched, before the setup', async () => {
    const setupCommand = `touch '${directory}/setup'`;

    expect(await prepare({repos: [{...repo(), url: 'file:///missing'}], setupCommand})).toBe(128);

    expect(existsSync(join(directory, 'setup'))).toBe(false);
  });
});

describe('the setup command', () => {
  it('runs in the first repo, exactly as it is written', async () => {
    const setupCommand = `pwd -P > out\nprintf '%s' '$(touch pwned) "\`' >> out`;

    expect(await prepare({repos: [repo('docs'), repo()], setupCommand})).toBe(0);

    expect(read('repos/docs/out')).toMatch(/\/volume\/repos\/docs\n\$\(touch pwned\) "`$/);
  });

  it('runs at home without repos', async () => {
    expect(await prepare({repos: [], setupCommand: 'touch here'})).toBe(0);

    expect(read('home/here')).toBe('');
  });

  it.each([
    ['exit 3', 3],
    ['kill -TERM $$', 1],
  ])('fails the prepare with its own exit code: %s', async (setupCommand, exitCode) => {
    expect(await prepare({setupCommand})).toBe(exitCode);
    expect(existsSync(paths.socket)).toBe(false);
  });

  it('has the variables of the project, but not the token', async () => {
    const environment = {API_KEY: `${TRICKY}\n`, HOME: '/tmp', SOFA_PREPARE_TOKEN: 'mine'};

    await prepare({setupCommand: 'env > out; printf "%s" "$API_KEY" > key', environment});

    expect(read('repos/app/key')).toBe(environment.API_KEY);
    const output = read('repos/app/out');
    expect(output).toContain(`HOME=${paths.volume}/home\n`);
    expect(output).not.toContain('SOFA_PREPARE_TOKEN');
    expect(output).not.toContain('prepare-token');
  });

  it('gets the signal that stops the prepare', async () => {
    const setupCommand = `trap 'echo stopped > out; exit 0' TERM; touch ready; while :; do sleep 0.05; done`;
    const exitCode = prepare({setupCommand});
    await expect.poll(() => read('repos/app/ready')).toBe('');

    runner.stop('SIGTERM');

    // Never a success, even if the command ends as one
    expect(await exitCode).toBe(1);
    expect(read('repos/app/out')).toBe('stopped\n');
  });

  it('does not wait for a config after a signal', async () => {
    // Stays open
    server.removeAllListeners('request');
    const requested = once(server, 'request');
    const exitCode = prepare();
    await requested;

    runner.stop('SIGTERM');

    expect(await exitCode).toBe(1);
  });

  it('does not start after a signal', async () => {
    runner.stop('SIGINT');

    expect(await prepare({setupCommand: 'touch out'})).toBe(1);
    expect(existsSync(join(paths.volume, 'repos/app/out'))).toBe(false);
  });
});

describe('the dev tools', () => {
  let miseCalls: () => string[][];

  beforeEach(() => {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    stubPath(bin);
    // Adds each tool to the config, like the real one, except for the unknown one
    const script = `[ "$5" != unknown ] || { echo "$5 not found"; exit 1; }
      [ "$5" != slow ] || { touch '${directory}/started'; exec sleep 20; }
      mkdir -p "$(dirname "$3")" && echo "$5" >>"$3"`;
    miseCalls = fakeCommand(bin, 'mise', script);
  });

  it('are installed after the setup command, without the config of mise', async () => {
    const setupCommand = 'command -v mise >out; [ ! -e ~/.config/mise ]';

    expect(await prepare({setupCommand, devTools: ['fzf', 'unknown', 'bat']})).toBe(0);

    expect(miseCalls().map(args => args.at(-1))).toEqual(['fzf', 'unknown', 'bat']);
    expect(read('home/.config/mise/conf.d/10-sofa.toml')).toBeNull();
    expect(read('home/.local/state/sofa/dev-tools.log')).toContain('unknown not found');
  });

  it('do not keep the prepare from stopping, which then fails', async () => {
    const exitCode = prepare({devTools: ['slow', 'fzf']});
    await expect.poll(() => existsSync(join(directory, 'started')), {timeout: 10_000}).toBe(true);

    runner.stop('SIGTERM');

    expect(await exitCode).toBe(1);
    expect(miseCalls()).toHaveLength(1);
  });
});

describe('Git credentials', () => {
  it('are there while the setup runs', async () => {
    const setupCommand = `${askForCredential(REQUEST)} > out`;

    expect(await prepare({setupCommand})).toBe(0);

    expect(JSON.parse(read('repos/app/out') ?? '')).toMatchObject({
      ok: true,
      credential: {password: 'ghs_secret'},
    });
    expect(requests).toEqual([RECORDED_REQUEST]);
    expect(existsSync(paths.socket)).toBe(false);
  });

  it('are there while Git fetches', async () => {
    const bin = join(directory, 'bin');
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], {encoding: 'utf8'}).trim();
    mkdirSync(bin);
    // Like a Git whose credential helper asks for one
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
if [ "$1" = fetch ]; then
  ${askForCredential(REQUEST)} > '${directory}/credential' || exit
fi
exec '${realGit}' "$@"
`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);

    expect(await prepare()).toBe(0);

    expect(readFileSync(join(directory, 'credential'), 'utf8')).toContain('ghs_secret');
    expect(requests).toEqual([RECORDED_REQUEST]);
  });

  it('are all that the socket gives, to this user only', async () => {
    let mode = 0;
    const running = prepare({
      setupCommand: `${askForCredential({type: 'ready'})} > out; while [ ! -e done ]; do sleep 0.05; done`,
    });
    await expect.poll(() => read('repos/app/out')).toMatch(/\n$/);
    mode = statSync(paths.socket).mode & 0o777;
    writeFileSync(join(paths.volume, 'repos/app/done'), '');
    expect(await running).toBe(0);

    expect(mode).toBe(0o600);
    expect(JSON.parse(read('repos/app/out') ?? '')).toMatchObject({
      ok: false,
      code: 'INVALID_MESSAGE',
    });
    expect(requests).toEqual([]);
  });

  it('say why there are none', async () => {
    server.removeAllListeners('request');
    server.on('request', (request, response) => {
      if (request.url === '/internal/config') {
        response.end(JSON.stringify(config));
        return;
      }
      const error = {code: 'FORBIDDEN', message: 'The project has no access to nat-e/app'};
      response.writeHead(403).end(JSON.stringify({error}));
    });

    await prepare({setupCommand: `${askForCredential(REQUEST)} > out`});

    expect(JSON.parse(read('repos/app/out') ?? '')).toMatchObject({ok: false, code: 'FORBIDDEN'});
  });
});
