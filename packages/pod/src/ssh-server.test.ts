import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {type AddressInfo, createConnection, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SshEd25519PublicKeySchema} from '@sofa/contract';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {type SshServer, startSshServer} from './ssh-server.ts';

const GATEWAY_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINs1VFMmgvYgvUDb6osGiAqJiMd5BcVPuI6WHpHMDhW+';

let directory: string;
let sshdPath: string;
let port: number;
let server: SshServer | undefined;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-sshd-'));
  sshdPath = join(directory, 'sshd');
  port = await freePort();
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  rmSync(directory, {recursive: true});
});

async function freePort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server that listens on a port has an AddressInfo
  const address = listener.address() as AddressInfo;
  listener.close();
  await once(listener, 'close');
  return address.port;
}

/** Replaces sshd with a program that writes its arguments to a file, then runs this script. */
function fakeSshd(script: string): void {
  const program = `#!${process.execPath}
    const {writeFileSync} = require('node:fs');
    writeFileSync(${JSON.stringify(join(directory, 'arguments'))}, process.argv.slice(2).join(' '));
    ${script}`;
  writeFileSync(sshdPath, program);
  chmodSync(sshdPath, 0o755);
}

function listenAfter(delayMs: number): string {
  return `setTimeout(() => require('node:net').createServer().listen(${port}, '127.0.0.1'), ${delayMs});`;
}

function start(workspaceName = 'fix-login', gatewayPublicKey = GATEWAY_KEY): Promise<SshServer> {
  return startSshServer({workspaceName, gatewayPublicKey, directory, sshdPath, port});
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function readServerFile(name: string): string {
  return readFileSync(join(directory, name), 'utf8');
}

it('starts sshd, and waits until it accepts connections', async () => {
  fakeSshd(listenAfter(300));

  server = await start();

  const socket = createConnection({host: '127.0.0.1', port});
  await once(socket, 'connect');
  socket.destroy();
  expect(readServerFile('arguments')).toBe(`-D -e -f ${directory}/sshd_config`);
});

it('only lets the gateway in, and only to tmux', async () => {
  fakeSshd(listenAfter(0));

  server = await start();

  expect(readServerFile('authorized_keys')).toBe(`${GATEWAY_KEY}\n`);
  expect(readServerFile('sshd_config').trimEnd().split('\n')).toEqual([
    `Port ${port}`,
    'ListenAddress 0.0.0.0',
    'PidFile none',
    'UsePAM no',
    'UseDNS no',
    'PerSourcePenalties no',
    `HostKey ${directory}/ssh_host_ed25519_key`,
    'PermitRootLogin no',
    'AllowUsers sofa',
    'AuthenticationMethods publickey',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    `AuthorizedKeysFile ${directory}/authorized_keys`,
    'StrictModes yes',
    'DisableForwarding yes',
    'PermitTunnel no',
    'PermitUserRC no',
    'PermitUserEnvironment no',
    'AcceptEnv TERM COLORTERM',
    'SetEnv HOME=/workspace/home SOFA_WORKSPACE=1 SOFA_WORKSPACE_NAME=fix-login LANG=C.UTF-8',
    'ForceCommand /usr/local/bin/tmux new-session -A -s main',
  ]);
  for (const name of ['authorized_keys', 'sshd_config', 'ssh_host_ed25519_key']) {
    expect(statSync(join(directory, name)).mode & 0o777, name).toBe(0o600);
  }
});

it('makes a new host key each time', async () => {
  fakeSshd(listenAfter(0));
  const first = await start();
  await first.stop();

  server = await start();

  expect(SshEd25519PublicKeySchema.parse(first.hostPublicKey)).toBe(first.hostPublicKey);
  expect(server.hostPublicKey).not.toBe(first.hostPublicKey);
  const derived = execFileSync('ssh-keygen', ['-y', '-f', join(directory, 'ssh_host_ed25519_key')]);
  expect(derived.toString().trim()).toBe(server.hostPublicKey);
});

it('fails when sshd stops', async () => {
  fakeSshd('process.exit(255);');

  await expect(start()).rejects.toThrow('sshd stopped (255)');
});

it('tells when sshd ends', async () => {
  fakeSshd(`${listenAfter(0)} setTimeout(() => process.exit(3), 1_000);`);

  const {exited} = await start();

  expect(await exited).toBe('3');
});

it('stops an sshd that never accepts connections', async () => {
  const pidPath = join(directory, 'pid');
  // Not with fakeSshd, as Node starts slower: this must write the file before the start times out
  writeFileSync(sshdPath, `#!/bin/sh\necho $$ >'${pidPath}'\nexec sleep 60\n`);
  chmodSync(sshdPath, 0o755);

  const options = {workspaceName: 'fix-login', gatewayPublicKey: GATEWAY_KEY};
  await expect(
    startSshServer({...options, directory, sshdPath, port, startTimeoutMs: 3_000}),
  ).rejects.toThrow('sshd did not start');

  const pid = Number(readFileSync(pidPath, 'utf8'));
  expect(pid).toBeGreaterThan(0);
  await expect.poll(() => isRunning(pid)).toBe(false);
});

it('fails when sshd is missing', async () => {
  await expect(start()).rejects.toThrow('ENOENT');
});

it.each([
  ['fix login', GATEWAY_KEY],
  ['fix\nPermitRootLogin yes', GATEWAY_KEY],
  ['fix-login', `${GATEWAY_KEY}\n${GATEWAY_KEY}`],
  ['fix-login', 'ssh-rsa AAAA'],
])('refuses the name %j with the key %j', async (name, key) => {
  await expect(start(name, key)).rejects.toThrow();
  expect(existsSync(join(directory, 'sshd_config'))).toBe(false);
});
