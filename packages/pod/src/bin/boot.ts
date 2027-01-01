import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {WorkspaceConfigSchema} from '@sofa/contract';
import {sendReady} from '../agent-connection.ts';
import {POD_PATHS, setUpWorkspace} from '../boot.ts';
import {fetchPodConfig, prepareEnvironment} from '../pod-config.ts';
import {MCP_URL_PATH, SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {stopTmux} from '../shutdown.ts';
import {type SshServer, startSshServer} from '../ssh-server.ts';
import {installDevTools} from '../user-settings.ts';

const AGENT_START_TIMEOUT_MS = 10_000;

let isShuttingDown = false;

/** Ends this process because another one did. Kubernetes then restarts the container. */
function exitAfter(name: string, reason: unknown): void {
  if (isShuttingDown) {
    return;
  }
  console.error(`${name} stopped (${reason})`);
  process.exit(1);
}

const config = await fetchPodConfig(WorkspaceConfigSchema, {
  apiUrl: requiredVariable('SOFA_API_INTERNAL_URL'),
  token: requiredVariable('SOFA_WORKSPACE_TOKEN'),
});

// Left by a container that stopped, if the folder outlives it
rmSync(SOCKET_PATH, {force: true});
rmSync(MCP_URL_PATH, {force: true});
const agent = spawn(process.execPath, [fileURLToPath(new URL('sofa-agent.js', import.meta.url))], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
const agentExit = once(agent, 'exit');
void agentExit.then(([code, signal]) => {
  exitAfter('sofa-agent', signal ?? code);
});

let sshServer: SshServer | undefined;
let installation: Promise<void> | undefined;
const stopping = new AbortController();

/** Ends everything in the workspace, and then this process. Does nothing when called again. */
async function shutDown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.info(`Shutting down (${signal})`);
  stopping.abort();
  await Promise.all([stopTmux(), installation]);
  await sshServer?.stop();
  agent.kill();
  await agentExit;
  process.exit(0);
}

const deadline = Date.now() + AGENT_START_TIMEOUT_MS;
while (!existsSync(SOCKET_PATH)) {
  if (Date.now() > deadline) {
    throw new Error('sofa-agent did not start');
  }
  await sleep(20);
}

// Only now, as `sofa-agent` needs the token, and no secret of the project
prepareEnvironment(config.environment, 'SOFA_WORKSPACE_TOKEN');

const mcpUrl = config.hasMetorial ? readFileSync(MCP_URL_PATH, 'utf8') : null;
await setUpWorkspace(config, {mcpUrl, socketPath: SOCKET_PATH});
// Until tmux runs, nothing needs a clean end, and a signal can end this process at once
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutDown(signal);
  });
}

if (config.gatewaySshPublicKey !== null) {
  sshServer = await startSshServer({
    workspaceName: config.name,
    gatewayPublicKey: config.gatewaySshPublicKey,
  });
  void sshServer.exited.then(reason => {
    exitAfter('sshd', reason);
  });
}
await sendReady(SOCKET_PATH, {sshHostPublicKey: sshServer?.hostPublicKey});
console.info('Workspace ready');
// Last, as it can take minutes
installation = installDevTools(config.settings.devTools ?? [], {
  home: POD_PATHS.home,
  signal: stopping.signal,
});
await installation;
