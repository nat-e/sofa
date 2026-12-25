import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createConnection} from 'node:net';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {SshEd25519PublicKeySchema, WORKSPACE_SSH_PORT, WorkspaceNameSchema} from '@sofa/contract';

const START_TIMEOUT_MS = 10_000;
const CONNECT_RETRY_MS = 50;

interface SshServerOptions {
  workspaceName: string;
  /** The only key that can connect. */
  gatewayPublicKey: string;
  /** The folder for the server's files, which only this user can write to. */
  directory?: string;
  sshdPath?: string;
  port?: number;
}

/** A running SSH server. */
export interface SshServer {
  process: ChildProcess;
  hostPublicKey: string;
}

/**
 * Starts the SSH server that the gateway connects to, and waits until it accepts connections. All it
 * offers is the tmux session `main`. Its host key is new each time.
 *
 * @throws {Error} If it does not start.
 */
export async function startSshServer({
  workspaceName,
  gatewayPublicKey,
  directory = '/var/lib/sofa-sshd',
  sshdPath = '/usr/sbin/sshd',
  port = WORKSPACE_SSH_PORT,
}: SshServerOptions): Promise<SshServer> {
  const hostKeyPath = join(directory, 'ssh_host_ed25519_key');
  const authorizedKeysPath = join(directory, 'authorized_keys');
  const configPath = join(directory, 'sshd_config');

  // Left by a container that stopped, if the folder outlives it. ssh-keygen would ask to replace it
  rmSync(hostKeyPath, {force: true});
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', hostKeyPath], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const hostPublicKey = SshEd25519PublicKeySchema.parse(
    readFileSync(`${hostKeyPath}.pub`, 'utf8').trim(),
  );

  const gatewayKey = SshEd25519PublicKeySchema.parse(gatewayPublicKey);
  writeFileSync(authorizedKeysPath, `${gatewayKey}\n`, {mode: 0o600});
  const name = WorkspaceNameSchema.parse(workspaceName);
  const config = `Port ${port}
ListenAddress 0.0.0.0
PidFile none
UsePAM no
UseDNS no
PerSourcePenalties no
HostKey ${hostKeyPath}
PermitRootLogin no
AllowUsers sofa
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthorizedKeysFile ${authorizedKeysPath}
StrictModes yes
DisableForwarding yes
PermitTunnel no
PermitUserRC no
PermitUserEnvironment no
AcceptEnv TERM COLORTERM
SetEnv HOME=/workspace/home SOFA_WORKSPACE=1 SOFA_WORKSPACE_NAME=${name} LANG=C.UTF-8
ForceCommand /usr/local/bin/tmux new-session -A -s main
`;
  writeFileSync(configPath, config, {mode: 0o600});

  const child = spawn(sshdPath, ['-D', '-e', '-f', configPath], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await waitForPort(port, child);
  return {process: child, hostPublicKey};
}

/** Waits until a port of this machine accepts connections. Throws if `server` ends before. */
async function waitForPort(port: number, server: ChildProcess): Promise<void> {
  const stopped = new AbortController();
  const failure = once(server, 'exit', {signal: stopped.signal}).then(([code, signal]) => {
    throw new Error(`sshd stopped (${signal ?? code})`);
  });
  const connected = async () => {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!stopped.signal.aborted && !(await acceptsConnections(port))) {
      if (Date.now() > deadline) {
        throw new Error('sshd did not start');
      }
      await sleep(CONNECT_RETRY_MS);
    }
  };
  try {
    await Promise.race([failure, connected()]);
  } finally {
    stopped.abort();
    failure.catch(() => undefined);
  }
}

async function acceptsConnections(port: number): Promise<boolean> {
  const socket = createConnection({host: '127.0.0.1', port});
  try {
    await once(socket, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}
