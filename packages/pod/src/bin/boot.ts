import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {BootConfigSchema} from '@sofa/contract';
import {sendReady} from '../agent-connection.ts';
import {setUpWorkspace} from '../boot.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {stopTmux} from '../shutdown.ts';
import {type SshServer, startSshServer} from '../ssh-server.ts';

const AGENT_START_TIMEOUT_MS = 10_000;

let isShuttingDown = false;
let sshServer: SshServer | undefined;

/** Stops this process because another one did, for Kubernetes to restart the container. */
function exitAfter(name: string, reason: unknown): void {
  if (isShuttingDown) {
    return;
  }
  console.error(`${name} stopped (${reason})`);
  process.exit(1);
}

const config = BootConfigSchema.parse(JSON.parse(requiredVariable('SOFA_BOOT_CONFIG')));

// Left by a container that stopped, if the folder outlives it
rmSync(SOCKET_PATH, {force: true});
const agent = spawn(process.execPath, [fileURLToPath(new URL('sofa-agent.js', import.meta.url))], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
const agentExit = once(agent, 'exit');
void agentExit.then(([code, signal]) => {
  exitAfter('sofa-agent', signal ?? code);
});

/** Ends everything in the workspace, and then this process. Does nothing when called again. */
async function shutDown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.info(`Shutting down (${signal})`);
  await stopTmux();
  agent.kill();
  await Promise.all([agentExit, sshServer?.stop()]);
  process.exit(0);
}

const deadline = Date.now() + AGENT_START_TIMEOUT_MS;
while (!existsSync(SOCKET_PATH)) {
  if (Date.now() > deadline) {
    throw new Error('sofa-agent did not start');
  }
  await sleep(20);
}

// Not for secrecy: it keeps the token and the long config out of logs that print the environment
const {env} = process;
delete env.SOFA_WORKSPACE_TOKEN;
delete env.SOFA_BOOT_CONFIG;

await setUpWorkspace(config, {chezmoiRepo: env.SOFA_CHEZMOI_REPO});
// Until tmux runs, nothing needs a clean end, and a signal can end this process at once
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutDown(signal);
  });
}

if (env.SOFA_GATEWAY_SSH_PUBLIC_KEY) {
  sshServer = await startSshServer({
    workspaceName: requiredVariable('SOFA_WORKSPACE_NAME'),
    gatewayPublicKey: env.SOFA_GATEWAY_SSH_PUBLIC_KEY,
  });
  void sshServer.exited.then(reason => {
    exitAfter('sshd', reason);
  });
}
await sendReady(SOCKET_PATH, {sshHostPublicKey: sshServer?.hostPublicKey});
console.info('Workspace ready');
