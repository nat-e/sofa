import {WorkspaceReportSchema} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {defineMiddleware} from 'hono/handler';
import {createApp, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {invalidBody, readBody} from './request-body.ts';
import {
  type AuthenticatedWorkspace,
  authenticateWorkspace,
  recordReport,
} from './workspace-store.ts';

interface WorkspaceEnv {
  Variables: {
    /** The workspace whose pod sent the request. */
    workspace: AuthenticatedWorkspace;
  };
}

/** Returns the app that only workspaces' pods reach, each with its own token. */
export function createInternalApp(database: Database): Hono {
  const routes = new Hono<WorkspaceEnv>();

  routes.use(
    defineMiddleware<WorkspaceEnv>(async (c, next) => {
      const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
      const workspace = token ? await authenticateWorkspace(database, token) : null;
      if (!workspace) {
        return unauthorized(c);
      }
      c.set('workspace', workspace);
      return next();
    }),
  );

  routes.post('/report', async c => {
    const body = await readBody(c, WorkspaceReportSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid report', body.errors);
    }
    const isRecorded = await recordReport(database, c.get('workspace'), body.value);
    return isRecorded ? c.json({ok: true}) : unauthorized(c);
  });

  const app = createApp('internal');
  app.route('/internal', routes);
  return app;
}

function unauthorized(c: Context) {
  return c.json(errorEnvelope('UNAUTHORIZED', 'Unknown or revoked workspace token'), 401);
}
