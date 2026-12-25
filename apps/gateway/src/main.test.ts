import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readdirSync, readFileSync, rmSync, statSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  API_VERSION_HEADER,
  MIN_CLI_VERSION,
  type WorkspaceConnectResponse,
  WorkspaceConnectResponseSchema,
} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';
const CONNECTION: WorkspaceConnectResponse = WorkspaceConnectResponseSchema.parse({
  workspaceId: '0197f3a0-0000-7000-8000-000000000000',
  name: 'taxes',
  state: 'running',
  podIp: '10.42.0.17',
  sshPort: 2222,
  sshHostPublicKey: HOST_KEY,
});
const MOSH = "mosh-server 'new' '-c' '256' '-s' '-l' 'LANG=en_US.UTF-8' '--' 'attach' 'taxes'";

let directory: string;
let server: Server;
let apiUrl: string;
let requests: Array<{url?: string; version: unknown}>;
let answer: {status: number; body: string};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-gateway-'));
  requests = [];
  answer = {status: 200, body: JSON.stringify(CONNECTION)};
  server = createServer(({url, headers}, response) => {
    requests.push({url, version: headers[API_VERSION_HEADER]});
    response.writeHead(answer.status).end(answer.body);
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const {port} = server.address() as AddressInfo;
  apiUrl = `http://localhost:${port}`;
});

afterEach(() => {
  server.close();
  rmSync(directory, {recursive: true});
});

/** Returns the path of the only file that the helper left. */
function knownHostsPath(): string {
  const [name = '', ...others] = readdirSync(directory);
  expect(name).toMatch(/^sofa-kh\./);
  expect(others).toEqual([]);
  return join(directory, name);
}

/** Runs the helper as `sofa-gateway-dispatch` does, for a client that sent this command. */
function run(command?: string, url = apiUrl) {
  return new Promise<{code: unknown; stdout: string; stderr: string}>(resolve => {
    execFile(
      process.execPath,
      ['src/main.ts', directory],
      {env: {...process.env, SSH_ORIGINAL_COMMAND: command, SOFA_API_PRIVATE_URL: url}},
      (error, stdout, stderr) => {
        resolve({code: error ? error.code : 0, stdout, stderr});
      },
    );
  });
}

it.each([
  ['attach taxes', 'ssh'],
  [MOSH, 'mosh'],
])('pins the host key for %s, and prints where to connect', async (command, mode) => {
  const {code, stdout} = await run(command);

  expect(code).toBe(0);
  const path = knownHostsPath();
  expect(stdout).toBe(`${mode}\t10.42.0.17\t2222\t${path}\n`);
  expect(readFileSync(path, 'utf8')).toBe(`[10.42.0.17]:2222 ${HOST_KEY}\n`);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(requests).toEqual([{url: '/v1/workspaces/taxes/connect', version: MIN_CLI_VERSION}]);
});

it('accepts a pod with an IPv6 address', async () => {
  answer.body = JSON.stringify({...CONNECTION, podIp: 'fd00::17'});

  const {stdout} = await run('attach taxes');

  const path = knownHostsPath();
  expect(stdout).toBe(`ssh\tfd00::17\t2222\t${path}\n`);
  expect(readFileSync(path, 'utf8')).toBe(`[fd00::17]:2222 ${HOST_KEY}\n`);
});

describe('fails without connecting', () => {
  it.each([undefined, '', 'id', 'attach a b', 'attach ../status'])(
    'when the client asks for %j',
    async command => {
      const {code, stdout, stderr} = await run(command);

      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).not.toBe('');
      expect(requests).toEqual([]);
      expect(readdirSync(directory)).toEqual([]);
    },
  );

  it.each([
    [404, 'NOT_FOUND', 'Workspace taxes not found'],
    [409, 'WORKSPACE_NOT_RUNNING', 'Workspace taxes is starting'],
    [503, 'WORKSPACE_UNREACHABLE', 'Workspace taxes does not accept connections now'],
  ])('when the API answers with %i', async (status, code, message) => {
    answer = {status, body: JSON.stringify({error: {code, message}})};

    // Before mosh-server would start
    expect(await run(MOSH)).toEqual({code: 1, stdout: '', stderr: `${message}\n`});
    expect(readdirSync(directory)).toEqual([]);
  });

  it.each([
    [502, '{}', 'The Sofa API answered HTTP 502\n'],
    [200, '{}', 'The Sofa API gave an invalid answer\n'],
    [200, '<html>', 'The Sofa API does not answer\n'],
    [
      200,
      JSON.stringify({...CONNECTION, podIp: '-oProxyCommand=id'}),
      'The Sofa API gave an invalid answer\n',
    ],
  ])('when the API answers with %i and %s', async (status, body, stderr) => {
    answer = {status, body};

    expect(await run('attach taxes')).toEqual({code: 1, stdout: '', stderr});
    expect(readdirSync(directory)).toEqual([]);
  });

  it('when the API is unreachable or unknown', async () => {
    expect(await run('attach taxes', 'http://localhost:1')).toMatchObject({
      code: 1,
      stderr: 'The Sofa API does not answer\n',
    });
    expect(await run('attach taxes', '')).toMatchObject({
      code: 1,
      stderr: 'The gateway is not configured\n',
    });
  });
});
