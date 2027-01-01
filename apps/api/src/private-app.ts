import {
  type HealthResponse,
  type InboxResponse,
  MIN_CLI_VERSION,
  type StatusResponse,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {createApp} from './app.ts';
import type {BuildManager} from './build-manager.ts';
import {requireSupportedCli} from './cli-version.ts';
import type {Database} from './database.ts';
import type {EventRouter} from './event-router.ts';
import {createEventRoutes, createEventRuleRoutes} from './event-routes.ts';
import {requestIdentity} from './identity.ts';
import {listInbox} from './inbox-store.ts';
import {log} from './log.ts';
import {createLoginPages, createLoginRoutes} from './login-routes.ts';
import {createMacRoutes} from './mac-routes.ts';
import type {PhoneManager} from './phone-manager.ts';
import {createProjectRoutes} from './project-routes.ts';
import {createProviderRoutes} from './provider-routes.ts';
import type {ProviderTokenManager} from './provider-tokens.ts';
import type {ScheduleManager} from './schedule-manager.ts';
import {createScheduleRoutes} from './schedule-routes.ts';
import type {UserLogins} from './user-logins.ts';
import {createSettingsRoutes} from './user-routes.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {createWorkspaceRoutes} from './workspace-routes.ts';

interface PrivateAppOptions {
  database: Database;
  workspaces: WorkspaceManager;
  schedules: ScheduleManager;
  events: EventRouter;
  /** The logins of users to services. */
  userLogins: UserLogins;
  /** Whether users can sign in to GitHub. By default, they cannot. */
  hasGitHub?: boolean;
  /** The origin of this listener for browsers, as `parsePrivateUrl` returns it. */
  privateUrl: string;
  /** The key that the secrets of projects are encrypted with. */
  encryptionKey: Buffer;
  /** The logins of the model subscriptions. */
  providerTokens: ProviderTokenManager;
  /** The phones that a Mac lends, or null, the default, without any. */
  phones?: PhoneManager | null;
  /** The manager of the builds that a Mac runs, or null, the default, without any. */
  builds?: BuildManager | null;
  /** The domain that previews are under. Without it, workspaces have no preview URLs. */
  previewDomain?: string;
  /** The control plane's own version. */
  version: string;
}

/**
 * Returns the app only the tailnet gateway and Kubernetes probes reach: the API of the CLI and the Mac, and
 * the pages where users sign in.
 */
export function createPrivateApp({
  database,
  workspaces,
  schedules,
  events,
  userLogins,
  hasGitHub = false,
  privateUrl,
  encryptionKey,
  providerTokens,
  phones = null,
  builds = null,
  previewDomain,
  version,
}: PrivateAppOptions): Hono {
  const app = createApp('private', {
    quietPaths: ['/healthz', '/readyz', '/mac/next', /^\/mac\/builds\/[^/]+\/log$/],
  });

  app.get('/healthz', c => c.json({ok: true} satisfies HealthResponse));
  app.get('/readyz', async c => {
    try {
      await database.ping();
    } catch (error) {
      log.warn('Not ready', {error});
      return c.json({ok: false, database: 'error'} satisfies HealthResponse, 503);
    }
    if (!workspaces.isReady || !schedules.isReady) {
      log.warn('Not ready', {reason: 'The jobs have not started'});
      return c.json({ok: false, database: 'ok'} satisfies HealthResponse, 503);
    }
    return c.json({ok: true, database: 'ok'} satisfies HealthResponse);
  });

  if (builds) {
    app.route('/mac', createMacRoutes(builds));
  }

  // Not under `/v1`, as a browser does not say the version of a CLI
  app.route('/login', createLoginPages({database, userLogins, hasGitHub}));

  app.use('/v1/*', requireSupportedCli, requestIdentity(database));

  app.get('/v1/status', async c => {
    await database.ping();
    const status: StatusResponse = {
      version,
      minCliVersion: MIN_CLI_VERSION,
      database: 'ok',
      ...(phones ? {mac: await phones.getMacStatus()} : {}),
    };
    return c.json(status);
  });
  app.get('/v1/inbox', async c =>
    c.json({items: await listInbox(database)} satisfies InboxResponse),
  );
  app.route('/v1/events', createEventRoutes(events));
  app.route('/v1/event-rules', createEventRuleRoutes(database));
  app.route('/v1/logins', createLoginRoutes({database, userLogins, hasGitHub, privateUrl}));
  app.route('/v1/projects', createProjectRoutes({database, workspaces, schedules, encryptionKey}));
  app.route('/v1/providers', createProviderRoutes(providerTokens));
  app.route('/v1/schedules', createScheduleRoutes(database, schedules));
  app.route('/v1/settings', createSettingsRoutes(database));
  app.route('/v1/workspaces', createWorkspaceRoutes(database, workspaces, previewDomain));

  return app;
}
