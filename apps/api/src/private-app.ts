import {
  type HealthResponse,
  type InboxResponse,
  MIN_CLI_VERSION,
  type StatusResponse,
  UpdateSettingsRequestSchema,
} from '@sofa/contract';
import type {Hono} from 'hono';
import {createApp} from './app.ts';
import {requireSupportedCli} from './cli-version.ts';
import type {Database} from './database.ts';
import {listInbox} from './inbox-store.ts';
import {log} from './log.ts';
import {createProjectRoutes} from './project-routes.ts';
import {invalidBody, readBody} from './request-body.ts';
import type {ScheduleManager} from './schedule-manager.ts';
import {createScheduleRoutes} from './schedule-routes.ts';
import {getOrCreateSettings, updateSettings} from './settings-store.ts';
import type {WorkspaceSyncCoordinator} from './sync.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {createWorkspaceRoutes} from './workspace-routes.ts';

interface PrivateAppOptions {
  database: Database;
  workspaces: WorkspaceManager;
  schedules: ScheduleManager;
  syncs: WorkspaceSyncCoordinator;
  /** The domain that previews are under. Without it, workspaces have no preview URLs. */
  previewDomain?: string;
  /** The control plane's own version. */
  version: string;
}

/** Returns the app only the tailnet gateway and Kubernetes probes reach: the CLI's API. */
export function createPrivateApp({
  database,
  workspaces,
  schedules,
  syncs,
  previewDomain,
  version,
}: PrivateAppOptions): Hono {
  const app = createApp('private', {quietPaths: ['/healthz', '/readyz']});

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

  app.use('/v1/*', requireSupportedCli);

  app.get('/v1/status', async c => {
    const {paused, maxLargeWorkspaces} = await getOrCreateSettings(database);
    const status: StatusResponse = {
      version,
      minCliVersion: MIN_CLI_VERSION,
      database: 'ok',
      paused,
      maxLargeWorkspaces,
    };
    return c.json(status);
  });
  app.get('/v1/settings', async c => c.json(await getOrCreateSettings(database)));
  app.patch('/v1/settings', async c => {
    const body = await readBody(c, UpdateSettingsRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid settings', body.errors);
    }
    const {previous, current} = await updateSettings(database, body.value);
    const hasMoreSlots =
      previous.paused || current.maxLargeWorkspaces > previous.maxLargeWorkspaces;
    if (!current.paused && hasMoreSlots) {
      await workspaces.requestSchedule();
    }
    return c.json(current);
  });
  app.get('/v1/inbox', async c =>
    c.json({items: await listInbox(database)} satisfies InboxResponse),
  );
  app.route('/v1/projects', createProjectRoutes(database, workspaces, schedules));
  app.route('/v1/schedules', createScheduleRoutes(database, schedules));
  app.route('/v1/workspaces', createWorkspaceRoutes(database, workspaces, syncs, previewDomain));

  return app;
}
