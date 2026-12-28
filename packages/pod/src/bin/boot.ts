import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {
  type BootConfig,
  BootConfigSchema,
  isAutonomousKind,
  UserSettingsSchema,
} from '@sofa/contract';
import {sendReady} from '../agent-connection.ts';
import {POD_PATHS, setUpWorkspace} from '../boot.ts';
import {Job} from '../job.ts';
import {MCP_URL_PATH, SOCKET_PATH} from '../protocol.ts';
import {requiredVariable} from '../required-variable.ts';
import {stopTmux} from '../shutdown.ts';
import {type SshServer, startSshServer} from '../ssh-server.ts';
import {installDevTools} from '../user-settings.ts';

const AGENT_START_TIMEOUT_MS = 10_000;

let isShuttingDown = false;

/** Ends this process because another one did. Kubernetes then restarts the container, or fails the job. */
function exitAfter(name: string, reason: unknown): void {
  if (isShuttingDown) {
    return;
  }
  console.error(`${name} stopped (${reason})`);
  process.exit(1);
}

const {env} = process;
const config = BootConfigSchema.parse(JSON.parse(requiredVariable('SOFA_BOOT_CONFIG')));
const settings = UserSettingsSchema.parse(JSON.parse(env.SOFA_USER_SETTINGS ?? '{}'));
// Before any process starts. Not for secrecy: it keeps long texts out of logs that print the environment
delete env.SOFA_BOOT_CONFIG;
delete env.SOFA_USER_SETTINGS;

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

/**
 * Ends what `stopWork` stops, then `sofa-agent`, and then this process with this code. Does nothing
 * when called again.
 */
async function shutDown(stopWork: () => Promise<unknown>, exitCode = 0): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  await stopWork();
  agent.kill();
  await agentExit;
  process.exit(exitCode);
}

/** Shuts down when Kubernetes stops the pod. */
function shutDownOnSignal(stopWork: () => Promise<unknown>): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      console.info(`Shutting down (${signal})`);
      void shutDown(stopWork);
    });
  }
}

const deadline = Date.now() + AGENT_START_TIMEOUT_MS;
while (!existsSync(SOCKET_PATH)) {
  if (Date.now() > deadline) {
    throw new Error('sofa-agent did not start');
  }
  await sleep(20);
}

// `sofa-agent` has it. Not for secrecy either
delete env.SOFA_WORKSPACE_TOKEN;
const mcpUrl = env.SOFA_MCP_ENABLED === '1' ? readFileSync(MCP_URL_PATH, 'utf8') : null;

if (isAutonomousKind(config.kind)) {
  await runJob(config);
} else {
  await startWorkspace(config);
}

/** Runs a scheduled job or a triage, and then ends this process: with an error if its result is not known. */
async function runJob(jobConfig: BootConfig): Promise<void> {
  const job = new Job(jobConfig, {
    settings,
    mcpUrl,
    projectName: env.SOFA_PROJECT_NAME,
  });
  const stop = () => job.stop();
  shutDownOnSignal(stop);
  let exitCode = 0;
  try {
    await job.run();
  } catch (error) {
    console.error('Could not report the result of the job', error);
    exitCode = 1;
  }
  await shutDown(stop, exitCode);
}

/** Sets up a workspace for the user, which runs until Kubernetes stops the pod. */
async function startWorkspace(workspaceConfig: BootConfig): Promise<void> {
  let sshServer: SshServer | undefined;
  let installation: Promise<void> | undefined;
  const stopping = new AbortController();
  await setUpWorkspace(workspaceConfig, {
    settings,
    mcpUrl,
    socketPath: SOCKET_PATH,
  });
  // Until tmux runs, nothing needs a clean end, and a signal can end this process at once
  shutDownOnSignal(async () => {
    stopping.abort();
    await Promise.all([stopTmux(), installation]);
    await sshServer?.stop();
  });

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
  // Last, as it can take minutes
  installation = installDevTools(settings.devTools ?? [], {
    home: POD_PATHS.home,
    signal: stopping.signal,
  });
  await installation;
}
