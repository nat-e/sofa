import {spawn} from 'node:child_process';
import {existsSync, rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {BootConfigSchema} from '@sofa/contract';
import {sendReady} from '../agent-connection.ts';
import {setUpWorkspace} from '../boot.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {startSshServer} from '../ssh-server.ts';

const AGENT_START_TIMEOUT_MS = 10_000;

/** Stops this process because another one did, for Kubernetes to restart the container. */
function exitAfter(name: string, reason: unknown): never {
  console.error(`${name} stopped (${reason})`);
  process.exit(1);
}

const config = BootConfigSchema.parse(JSON.parse(requiredVariable('SOFA_BOOT_CONFIG')));

// Left by a container that stopped, if the folder outlives it
rmSync(SOCKET_PATH, {force: true});
const agent = spawn(process.execPath, [fileURLToPath(new URL('sofa-agent.js', import.meta.url))], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
agent.once('exit', (code, signal) => {
  exitAfter('sofa-agent', signal ?? code);
});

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

let sshHostPublicKey: string | undefined;
if (env.SOFA_GATEWAY_SSH_PUBLIC_KEY) {
  const server = await startSshServer({
    workspaceName: requiredVariable('SOFA_WORKSPACE_NAME'),
    gatewayPublicKey: env.SOFA_GATEWAY_SSH_PUBLIC_KEY,
  });
  void server.exited.then(reason => {
    exitAfter('sshd', reason);
  });
  sshHostPublicKey = server.hostPublicKey;
}
await sendReady(SOCKET_PATH, {sshHostPublicKey});
console.info('Workspace ready');
