import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createConnection} from 'node:net';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {SshEd25519PublicKeySchema, WORKSPACE_SSH_PORT, WorkspaceNameSchema} from '@sofa/contract';

const CONNECT_RETRY_MS = 50;

interface SshServerOptions {
  workspaceName: string;
  /** The only key that can connect. */
  gatewayPublicKey: string;
  /** The folder for the server's files, which only this user can write to. */
  directory?: string;
  sshdPath?: string;
  port?: number;
  startTimeoutMs?: number;
}

/** A running SSH server. */
export interface SshServer {
  hostPublicKey: string;
  /** The signal or code the server ends with, once it does. */
  exited: Promise<string>;
  /** Stops the server, and waits until it has ended. */
  stop(): Promise<void>;
}

/**
 * Starts the SSH server that the gateway connects to, and waits until it accepts connections. All it
 * offers is the tmux session `main`. Its host key is new each time.
 *
 * @throws {Error} If it does not start. It then no longer runs.
 */
export async function startSshServer({
  workspaceName,
  gatewayPublicKey,
  directory = '/var/lib/sofa-sshd',
  sshdPath = '/usr/sbin/sshd',
  port = WORKSPACE_SSH_PORT,
  startTimeoutMs = 10_000,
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
  // Before anything else can wait, or its exit could be missed
  const exited = exitReason(child);
  try {
    await waitForPort(port, exited, startTimeoutMs);
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    hostPublicKey,
    exited,
    async stop() {
      child.kill();
      await exited;
    },
  };
}

/** Waits until a process ends, and returns its signal or code. Rejects if it cannot start. */
async function exitReason(child: ChildProcess): Promise<string> {
  const [code, signal]: unknown[] = await once(child, 'exit');
  return String(signal ?? code);
}

/** Waits until a port of this machine accepts connections. Throws if its server ends before. */
async function waitForPort(
  port: number,
  exited: Promise<string>,
  timeoutMs: number,
): Promise<void> {
  const failure = exited.then((reason): never => {
    throw new Error(`sshd stopped (${reason})`);
  });
  const deadline = Date.now() + timeoutMs;
  while (!(await Promise.race([failure, acceptsConnections(port)]))) {
    if (Date.now() > deadline) {
      throw new Error('sshd did not start');
    }
    await Promise.race([failure, sleep(CONNECT_RETRY_MS)]);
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
