import {createServer, type Server, type ServerOptions} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getRequestListener} from '@hono/node-server';
import {SshEd25519PublicKeySchema} from '@sofa/contract';
import type {Hono} from 'hono';
import {type Alert, createAlerter} from './alerts.ts';
import {createApp} from './app.ts';
import {BuildManager} from './build-manager.ts';
import {Database} from './database.ts';
import {databaseUrl} from './db-url.ts';
import {EventRouter} from './event-router.ts';
import {GitHubApp, parseGitHubConfig} from './github.ts';
import {GitHubLogins} from './github-logins.ts';
import {createInternalApp} from './internal-app.ts';
import {createJobQueue, startJobQueue, stopJobQueue} from './job-queue.ts';
import {createKubernetesCluster} from './k8s.ts';
import {log} from './log.ts';
import {createOutpost} from './outpost.ts';
import {createPhoneDriver} from './phone-driver.ts';
import {PhoneManager} from './phone-manager.ts';
import {registerPhoneTools} from './phone-tools.ts';
import {PodCommandCoordinator} from './pod-commands.ts';
import {logPrepareFailure, type OnPrepareFailed} from './prepare-store.ts';
import {parsePreviewDomain, parseWebhookHost} from './preview-url.ts';
import {createPrivateApp} from './private-app.ts';
import {PrivateToolRegistry} from './private-tools.ts';
import {parseTokenEncryptionKey} from './provider-crypto.ts';
import {ProviderTokenManager} from './provider-tokens.ts';
import {createPublicServer} from './public-server.ts';
import {Reconciler} from './reconciler.ts';
import {ScheduleManager} from './schedule-manager.ts';
import {parseSelfIdentity} from './self-actor.ts';
import {TriageManager} from './triage-manager.ts';
import {logTriggerPause, type OnTriggerPaused} from './trigger-failures.ts';
import {createWebhookRoutes, parseWebhookSecret} from './webhook-routes.ts';
import {WorkspaceManager} from './workspace-manager.ts';
import {logWorkspaceFailure, type OnWorkspaceFailed} from './workspace-store.ts';
import {registerWorkspaceTools} from './workspace-tools.ts';

/** The time a refresh of a provider's login has to end when the API stops. */
const PROVIDER_REFRESH_STOP_MS = 15_000;
/** The time between two alerts of the same kind about the Mac or its phones. */
const MAC_ALERT_INTERVAL_MS = 60 * 60_000;

const {
  PUBLIC_PORT = '8080',
  PRIVATE_PORT = '8081',
  INTERNAL_PORT = '8082',
  SOFA_VERSION = 'dev',
  KUBERNETES_SERVICE_HOST,
  KUBERNETES_SERVICE_PORT,
  SOFA_WORKSPACES_NAMESPACE = 'sofa-workspaces',
  SOFA_WORKSPACE_IMAGE = 'ghcr.io/nat-e/sofa-workspace:main',
  SOFA_STORAGE_CLASS = 'sofa-workspace',
  SOFA_PRIORITY_CLASS = 'sofa-workspace',
  SOFA_API_INTERNAL_URL = 'http://sofa-api-internal.sofa.svc.cluster.local:8082',
  SOFA_GATEWAY_SSH_PUBLIC_KEY,
  SOFA_PREVIEW_DOMAIN,
  SOFA_WEBHOOK_HOST,
  SOFA_RECONCILE_INTERVAL_MS = '30000',
  SOFA_IDLE_SLEEP_MINUTES = '30',
  SOFA_JOB_TIMEOUT_MS = '7200000',
  SOFA_PREPARE_CRON = '0 3 * * *',
  SOFA_PREPARE_TIMEZONE = 'UTC',
  SOFA_TOKEN_ENCRYPTION_KEY,
  SOFA_PROVIDER_REFRESH_INTERVAL_MS = '300000',
} = process.env;

function parsePort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || Number.isNaN(port) || port > 65_535) {
    throw new Error(`Invalid port "${value}": it must be an integer from 0 to 65535`);
  }
  return port;
}

function parseSshPublicKey(value?: string): string | undefined {
  const {data, error} = SshEd25519PublicKeySchema.optional().safeParse(value);
  if (error) {
    throw new Error(`Invalid SOFA_GATEWAY_SSH_PUBLIC_KEY: ${error.issues[0]?.message}`);
  }
  return data;
}

/** Returns the milliseconds that the variable called `name` has. */
function parseMilliseconds(name: string, value: string): number {
  const milliseconds = Number(value);
  // Node would run a longer timer at once
  if (!/^\d+$/.test(value) || milliseconds < 1 || milliseconds > 2 ** 31 - 1) {
    throw new Error(`Invalid ${name} "${value}": it must be in milliseconds`);
  }
  return milliseconds;
}

/** Returns the time that a workspace can be idle, in milliseconds. */
function parseIdleSleep(minutes: string): number {
  const ms = Number(minutes) * 60_000;
  if (!/^\d+$/.test(minutes) || !Number.isSafeInteger(ms) || ms < 60_000) {
    throw new Error(`Invalid SOFA_IDLE_SLEEP_MINUTES "${minutes}": it must be an integer from 1`);
  }
  return ms;
}

function listen(listener: string, server: Server, port: string): void {
  server.listen(parsePort(port), '0.0.0.0', () => {
    const address = server.address();
    log.info('Listening', {listener, port: typeof address === 'object' ? address?.port : address});
  });
}

/** Returns a server that waits for running requests when it closes, however long they take. */
function createAppServer(app: Hono, options: ServerOptions = {}): Server {
  return createServer(options, getRequestListener(app.fetch));
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => {
      resolve();
    });
  });
}

const previewDomain = parsePreviewDomain(SOFA_PREVIEW_DOMAIN);
const webhookHost = parseWebhookHost(SOFA_WEBHOOK_HOST, previewDomain);
const webhookSecret = parseWebhookSecret(process.env);
const githubConfig = parseGitHubConfig(process.env);
const selfIdentity = parseSelfIdentity(process.env);
// Without the name of its bot, Sofa would react to its own events
if (webhookSecret !== null && githubConfig !== null && selfIdentity.githubAppSlug === null) {
  throw new Error('SOFA_METORIAL_WEBHOOK_SECRET and the GitHub App need SOFA_GITHUB_APP_SLUG');
}
const alerter = createAlerter(process.env);
const privateTools = new PrivateToolRegistry();
const outpost = createOutpost(process.env, privateTools);
const phoneDriver = createPhoneDriver(process.env);
const encryptionKey = parseTokenEncryptionKey(SOFA_TOKEN_ENCRYPTION_KEY);
const providerRefreshIntervalMs = parseMilliseconds(
  'SOFA_PROVIDER_REFRESH_INTERVAL_MS',
  SOFA_PROVIDER_REFRESH_INTERVAL_MS,
);
const jobTimeoutMs = parseMilliseconds('SOFA_JOB_TIMEOUT_MS', SOFA_JOB_TIMEOUT_MS);

const database = new Database(databaseUrl());
const boss = createJobQueue(database.url);
const cluster = createKubernetesCluster({
  namespace: SOFA_WORKSPACES_NAMESPACE,
  host: KUBERNETES_SERVICE_HOST,
  port: KUBERNETES_SERVICE_PORT,
});
const publicApp = createApp('public');
const publicServer = createPublicServer({
  database,
  cluster,
  previewDomain,
  webhookHost,
  fallbackApp: publicApp,
});
const podCommands = new PodCommandCoordinator();
const providerTokens =
  encryptionKey &&
  new ProviderTokenManager({
    database,
    encryptionKey,
    intervalMs: providerRefreshIntervalMs,
    onProviderLoginNeeded({provider}) {
      alerter.notify({kind: 'provider_login', provider});
    },
  });
const githubLogins =
  githubConfig && encryptionKey
    ? new GitHubLogins({
        database,
        encryptionKey,
        client: githubConfig.client,
        onLoginNeeded() {
          alerter.notify({kind: 'provider_login', provider: 'github'});
        },
      })
    : null;
const github = githubConfig && new GitHubApp(githubConfig.app, githubLogins);

/** Forgets what the API keeps for a workspace's pod, whose token stopped working. */
function onWorkspaceRevoked(workspaceId: string): void {
  github?.clearCredentials(workspaceId);
  outpost?.revokeWorkspace(workspaceId);
  podCommands.revokeWorkspace(workspaceId);
  providerTokens?.revokeWorkspace(workspaceId);
  phones?.revokeWorkspace(workspaceId);
  builds.onWorkspaceStopped();
  publicServer.revokeWorkspace(workspaceId);
}

/** Forgets the GitHub tokens of a prepare's pod, whose own token stopped working. */
function onPrepareRevoked(runId: string): void {
  github?.clearPrepareCredentials(runId);
}

const onWorkspaceFailed: OnWorkspaceFailed = event => {
  onWorkspaceRevoked(event.workspaceId);
  logWorkspaceFailure(event);
  const {workspaceName, projectName} = event;
  alerter.notify({kind: 'workspace_failed', workspaceName, projectName});
};
const onTriggerPaused: OnTriggerPaused = async event => {
  logTriggerPause(event);
  const {kind, triggerId, triggerName, projectName} = event;
  switch (kind) {
    case 'schedule':
      alerter.notify({kind: 'schedule_paused', scheduleName: triggerName, projectName});
      await schedules.applyChanges([triggerId]);
      break;
    case 'event_rule':
      alerter.notify({kind: 'rule_paused', ruleName: triggerName, projectName});
      break;
  }
};
const onPrepareFailed: OnPrepareFailed = event => {
  logPrepareFailure(event);
  alerter.notify({kind: 'prepare_failed', projectName: event.projectName});
};
const workspaces = new WorkspaceManager({
  database,
  boss,
  cluster,
  runtime: {
    image: SOFA_WORKSPACE_IMAGE,
    storageClass: SOFA_STORAGE_CLASS,
    priorityClass: SOFA_PRIORITY_CLASS,
    internalApiUrl: SOFA_API_INTERNAL_URL,
    gatewaySshPublicKey: parseSshPublicKey(SOFA_GATEWAY_SSH_PUBLIC_KEY),
    previewDomain,
    jobTimeoutMs,
    outpostEnabled: outpost !== null,
  },
  onWorkspaceRevoked,
  onWorkspaceFailed,
  onTriggerPaused,
  onSleepActivity() {
    reconciler.onSleepActivity();
  },
  onWorkspaceWakeLimit({workspaceName, projectName}) {
    alerter.notify({kind: 'workspace_wake_limit', workspaceName, projectName});
  },
  prepareSchedule: {cron: SOFA_PREPARE_CRON, timezone: SOFA_PREPARE_TIMEZONE},
  onPrepareRevoked,
  onPrepareFailed,
});
const schedules = new ScheduleManager({
  database,
  boss,
  onWorkspaceQueued: () => workspaces.requestSchedule(),
});
const triages = new TriageManager({
  database,
  onWorkspaceQueued: () => workspaces.requestSchedule(),
  onWorkspaceProposed({workspaceName, projectName}) {
    alerter.notify({kind: 'workspace_proposed', workspaceName, projectName});
  },
});
const events = new EventRouter({database, workspaces, self: selfIdentity, ruleHandler: triages});
// Here, as the server must exist before the manager of workspaces, which the events need
publicApp.route('/webhooks', createWebhookRoutes({secret: webhookSecret, events}));

/** The time of the last alert of each kind about the Mac, in milliseconds since 1970. */
const macAlertedAt = new Map<Alert['kind'], number>();

/** Alerts the user to a problem of the Mac or its phones, unless the last such alert is recent. */
function notifyAboutMac(alert: Alert): void {
  if (Date.now() - (macAlertedAt.get(alert.kind) ?? 0) >= MAC_ALERT_INTERVAL_MS) {
    macAlertedAt.set(alert.kind, Date.now());
    alerter.notify(alert);
  }
}

/** Alerts the user to a Mac that is away, once for the phones and the builds. */
function onMacAway(): void {
  notifyAboutMac({kind: 'mac_away'});
}

const phones =
  phoneDriver &&
  new PhoneManager({
    database,
    driver: phoneDriver,
    workspaces,
    onMacAway,
    onRealPhoneUnavailable(state) {
      notifyAboutMac({kind: 'real_phone_unavailable', state});
    },
  });
const builds = new BuildManager({
  database,
  workspaces,
  commands: podCommands,
  sourcesFolder: join(tmpdir(), 'sofa-build-sources'),
  onMacAway,
});
registerPhoneTools(privateTools, {phones, builds});
registerWorkspaceTools(privateTools, {database, workspaces, schedules, triages});
const reconciler = new Reconciler({
  database,
  cluster,
  onWorkspaceFailed,
  onTriggerPaused,
  onWorkspaceRevoked,
  onPrepareRevoked,
  onPrepareFailed,
  onSlotsFreed: () => workspaces.requestSchedule(),
  intervalMs: parseMilliseconds('SOFA_RECONCILE_INTERVAL_MS', SOFA_RECONCILE_INTERVAL_MS),
  idleSleepMs: parseIdleSleep(SOFA_IDLE_SLEEP_MINUTES),
  jobTimeoutMs,
});
const privateServer = createAppServer(
  createPrivateApp({
    database,
    workspaces,
    schedules,
    events,
    githubLogins,
    providerTokens,
    phones,
    builds,
    previewDomain,
    version: SOFA_VERSION,
  }),
);
const internalServer = createAppServer(
  createInternalApp({
    database,
    builds,
    github,
    outpost,
    providerTokens,
    podCommands,
    workspaces,
    onWorkspaceWaiting(event) {
      const {workspaceName, projectName} = event;
      alerter.notify({kind: 'workspace_waiting', workspaceName, projectName});
    },
  }),
  // A client of MCP can send a request for as long as it wants, but not its headers
  {requestTimeout: 0, headersTimeout: 15_000},
);
listen('public', publicServer.server, PUBLIC_PORT);
listen('private', privateServer, PRIVATE_PORT);
listen('internal', internalServer, INTERNAL_PORT);
outpost?.start();

let isShuttingDown = false;

/**
 * Lets running requests, then the reconciler and running jobs, then refreshes of logins, then alerts
 * finish, and closes the database. Node then exits by itself. Does nothing when a shutdown is
 * already running, as when both signals arrive.
 */
async function shutDown(signal: NodeJS.Signals): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  log.info('Shutting down', {signal});

  // The servers wait for all requests, and those of the pods for commands, tokens and tools stay
  // open
  podCommands.close();
  builds.close();
  providerTokens?.close();
  const outpostClosed = outpost?.close();
  try {
    await Promise.all([
      outpostClosed,
      publicServer.close(),
      closeServer(privateServer),
      closeServer(internalServer),
    ]);
    await reconciler.stop();
    await phones?.stop();
    await builds.stop();
    await stopJobQueue(boss);
    // Only the answer of a provider or GitHub has the new refresh token
    await providerTokens?.drain(PROVIDER_REFRESH_STOP_MS);
    await githubLogins?.drain();
    // Comes after all that can send alerts
    await alerter.drain();
    await database.close();
  } catch (error) {
    log.error('Shutdown failed', {error});
    process.exitCode = 1;
  }
}

/** Starts what works in the background, once Postgres answers. */
async function startJobs(): Promise<void> {
  await startJobQueue(boss);
  providerTokens?.start();
  await workspaces.start();
  await schedules.start();
  await phones?.start();
  await builds.start();
  // Needs the jobs, to give the slots it frees to queued workspaces
  reconciler.start();
}

startJobs().catch((error: Error) => {
  // Stopping also ends a start that still waits for Postgres
  if (!isShuttingDown) {
    log.error('Could not start the jobs', {error});
    process.exitCode = 1;
    process.kill(process.pid, 'SIGTERM');
  }
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void shutDown(signal);
  });
}
