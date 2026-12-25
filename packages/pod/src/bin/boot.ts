import {spawn} from 'node:child_process';
import {existsSync, rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {BootConfigSchema} from '@sofa/contract';
import {sendReady} from '../agent-connection.ts';
import {setUpWorkspace} from '../boot.ts';
import {SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';

const AGENT_START_TIMEOUT_MS = 10_000;

const config = BootConfigSchema.parse(JSON.parse(requiredVariable('SOFA_BOOT_CONFIG')));

// Left by a container that stopped, if the folder outlives it
rmSync(SOCKET_PATH, {force: true});
const agent = spawn(process.execPath, [fileURLToPath(new URL('sofa-agent.js', import.meta.url))], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
agent.once('exit', (code, signal) => {
  // Kubernetes then restarts the container
  console.error(`sofa-agent stopped (${signal ?? code})`);
  process.exit(1);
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

setUpWorkspace(config, {chezmoiRepo: env.SOFA_CHEZMOI_REPO});
await sendReady(SOCKET_PATH);
console.info('Workspace ready');
