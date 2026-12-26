import {once} from 'node:events';
import {createServer, type IncomingMessage, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {API_VERSION_HEADER} from '@sofa/contract';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {STATUS} from '../test/fixtures.ts';
import {runCli} from './cli.ts';
import {CliError} from './cli-error.ts';
import {spawnSelf} from './self-spawn.ts';

describe('sofa status', () => {
  let server: Server;
  let requests: IncomingMessage[];
  let answer: {status: number; body: string};

  beforeEach(async () => {
    requests = [];
    server = createServer((request, response) => {
      requests.push(request);
      response.writeHead(answer.status).end(answer.body);
    });
    server.listen(0, 'localhost');
    await once(server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
    const {port} = server.address() as AddressInfo;
    vi.stubEnv('SOFA_API_URL', `http://localhost:${port}/`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    server.close();
  });

  it('prints the status', async () => {
    answer = {status: 200, body: JSON.stringify(STATUS)};

    expect(await runCli(['status'])).toMatchInlineSnapshot(`
      "Version:               sha-1234567
      Minimum CLI version:   0.2.0
      Database:              ok
      Paused:                no
      Max large workspaces:  4"
    `);
    expect(requests[0]?.url).toBe('/v1/status');
    expect(requests[0]?.headers[API_VERSION_HEADER]).toBe('0.2.0');
  });

  it('prints JSON with --json, and ignores fields a newer API adds', async () => {
    answer = {status: 200, body: JSON.stringify({...STATUS, addedLater: {nested: true}})};

    expect(JSON.parse(await runCli(['status', '--json']))).toEqual(STATUS);
  });

  it('prints the last known status at once, and refreshes it in the background', async () => {
    answer = {status: 200, body: JSON.stringify(STATUS)};
    const live = await runCli(['status']);
    expect(spawnSelf).not.toHaveBeenCalled();
    // Offline
    answer = {status: 503, body: ''};

    const output = await runCli(['status']);
    expect(output).toMatch(/\nCached: {16}\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(output.replace(/\nCached: .*/, '')).toBe(live);
    expect(JSON.parse(await runCli(['status', '--json']))).toEqual({
      ...STATUS,
      cached: true,
      fetchedAt: expect.any(String),
    });

    expect(requests).toHaveLength(1);
    expect(spawnSelf).toHaveBeenCalledExactlyOnceWith([
      '_refresh-cache',
      'status',
      expect.stringMatching(/^[0-9a-f]{12}$/),
      expect.any(String),
    ]);
  });

  it('waits for the API with --live, and keeps the last known status if it fails', async () => {
    answer = {status: 200, body: JSON.stringify(STATUS)};
    await runCli(['status']);
    answer = {status: 200, body: JSON.stringify({...STATUS, paused: true})};
    expect(JSON.parse(await runCli(['status', '--live', '--json']))).toEqual({
      ...STATUS,
      paused: true,
    });

    answer = {status: 503, body: ''};
    await expect(runCli(['status', '--live'])).rejects.toThrow('HTTP 503');

    expect(await runCli(['status'])).toMatch(/Paused: +yes/);
  });

  it('asks to upgrade when the API requires a newer CLI', async () => {
    const error = {
      code: 'CLI_UPGRADE_REQUIRED',
      message: 'sofa CLI >= 0.3.0 required',
      minVersion: '0.3.0',
    };
    answer = {status: 426, body: JSON.stringify({error})};

    await expect(runCli(['status'])).rejects.toThrow(
      'sofa CLI >= 0.3.0 required (this is 0.2.0). Upgrade sofa',
    );
  });

  it.each([
    [
      503,
      '{"error": {"code": "ADDED_LATER", "message": "The database is unavailable"}}',
      'The database is unavailable',
    ],
    [502, 'Bad gateway', 'HTTP 502'],
    [200, '<html>', 'did not answer like a Sofa API'],
    [200, JSON.stringify({...STATUS, paused: undefined}), 'did not answer like a Sofa API'],
  ])('fails when the API answers %i %s', async (status, body, message) => {
    answer = {status, body};

    const run = runCli(['status']);

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow(message);
  });

  it('suggests checking Tailscale when the API is unreachable', async () => {
    vi.stubEnv('SOFA_API_URL', 'http://localhost:1');

    await expect(runCli(['status'])).rejects.toThrow(/^Cannot reach .*Tailscale/);
  });
});

it.each(['--version', '-V'])('prints the version with %s', async option => {
  expect(await runCli([option])).toBe('0.2.0');
});

it.each(['--help', '-h'])('prints the help with %s', async option => {
  const help = await runCli([option]);

  expect(help).toContain('Usage: sofa');
  expect(help).not.toContain('_refresh-cache');
});

it.each([
  [[], /^Usage: sofa/],
  [['stop'], /^Unknown command: stop/],
  [['status', '--yaml'], /--yaml/],
])('rejects the arguments %j', async (args, message) => {
  const run = runCli(args);

  await expect(run).rejects.toThrow(CliError);
  await expect(run).rejects.toThrow(message);
});

it.each([
  [['status', 'now'], /^Too many arguments: now/],
  [['projects', 'life', 'work'], /^Too many arguments: life work/],
  [['project', 'new', 'life', 'work'], /^Too many arguments: work/],
  [['project', 'edit'], /^Give the name/],
  [['project', 'export'], /^Give the name/],
  [['project', 'export', 'life', '--json'], /--json/],
  [['new'], /^Give the name of a project/],
  [['new', 'life', '--all'], /--all/],
  [['ls', 'life'], /^Too many arguments: life/],
  [['ls', '--name', 'life'], /--name/],
  [['ls', '--tsv', '--json'], /^Choose --tsv or --json/],
  [['attach', 'a', 'b'], /^Too many arguments: b/],
  [['attach', 'a', '--json'], /--json/],
  [['ls', '--ssh'], /--ssh/],
  [['urls', 'a', 'b'], /^Too many arguments: b/],
  [['urls', 'a', '--live'], /--live/],
  [['pause', ''], /^Give the name of a project/],
  [['pause', 'a', 'b'], /^Too many arguments: b/],
  [['pause', '--resume'], /--resume/],
  [['resume', ''], /^Give the name of a project/],
  [['resume', '--all'], /--all/],
  [['settings', 'paused'], /^Too many arguments: paused/],
  [['settings', '--live'], /--live/],
  [['settings', '--max-large', ''], /^Invalid --max-large ""/],
  [['settings', '--max-large', '0'], /^Invalid --max-large "0"/],
  [['settings', '--max-large=-1'], /^Invalid --max-large "-1"/],
  [['settings', '--max-large', '1.5'], /^Invalid --max-large "1.5"/],
  [['settings', '--max-large', '1e3'], /^Invalid --max-large "1e3"/],
  [['settings', '--max-large', '2147483648'], /^Invalid --max-large "2147483648"/],
  [['_connect'], /^Give the name of a workspace/],
  [['_connect', 'a', 'b'], /^Too many arguments: b/],
  [['ls', '--tsv', '--json', '--live'], /^Choose --tsv or --json/],
  [['new', 'life', '--live'], /--live/],
  [['sleep'], /^Give the name of a workspace/],
  [['sleep', 'a', 'b'], /^Too many arguments: b/],
  [['sleep', 'a', '--all'], /--all/],
  [['_refresh-cache', 'projects', '0123456789ab', 'token'], /^Invalid arguments/],
  [['_refresh-cache', 'status', '../../secret', 'token'], /^Invalid arguments/],
  [['_refresh-cache', 'status', '0123456789ab', 'token', 'more'], /^Invalid arguments/],
  [['schedules', 'stop'], /^Unknown command: schedules stop/],
  [['schedules', 'list', 'life'], /^Too many arguments: life/],
  [['schedules', '--cron', '* * * * *'], /--cron/],
  [['schedules', 'new', 'life', '--cron', '* * * * *'], /^Give the name of a schedule/],
  [['schedules', 'new', 'life', 'a'], /--cron/],
  [['schedules', 'new', 'life', 'a', '--cron', '', '--name', 'b'], /--name/],
  [
    ['schedules', 'new', 'life', 'a', '--cron', '* * * * *', '--prompt', 'a', '--file', 'b'],
    /^Choose --prompt or --file/,
  ],
  [['schedules', 'edit', 'a', '--prompt', 'a', '-f', 'b'], /^Choose --prompt or --file/],
  [['schedules', 'edit', 'a', '--project', 'life'], /--project/],
  [['schedules', 'pause'], /^Give the name of a schedule/],
  [['schedules', 'resume', 'a', 'b'], /^Too many arguments: b/],
  [['schedules', 'rm', 'a', '--all'], /--all/],
  [['schedules', 'run', 'a', '--tz', 'UTC'], /--tz/],
  [['rm'], /^Give the name of a workspace/],
  [['rm', 'a', 'b'], /^Too many arguments: b/],
  [['rm', 'a', '--tsv'], /--tsv/],
])('rejects the arguments %j before it needs a config', async (args, message) => {
  vi.stubEnv('SOFA_API_URL', '');
  vi.stubEnv('XDG_CONFIG_HOME', '/missing');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  await expect(runCli(args)).rejects.toThrow(message);
});
