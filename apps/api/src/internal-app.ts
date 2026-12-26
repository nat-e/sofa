import {
  GitCredentialRequestSchema,
  PodCommandResultSchema,
  type WorkspaceMessageListResponse,
  WorkspaceReportSchema,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {defineMiddleware} from 'hono/handler';
import {createApp, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {
  GitHubApiError,
  type GitHubApp,
  InvalidRepoPathError,
  RepoForbiddenError,
} from './github.ts';
import {log} from './log.ts';
import {invalidBody, readBody} from './request-body.ts';
import type {WorkspaceSyncCoordinator} from './sync.ts';
import {
  type AuthenticatedWorkspace,
  ackMessage,
  authenticateWorkspace,
  listPendingMessages,
  type OnWorkspaceWaiting,
  recordReport,
} from './workspace-store.ts';

interface WorkspaceEnv {
  Variables: {
    /** The workspace whose pod sent the request. */
    workspace: AuthenticatedWorkspace;
  };
}

interface InternalAppOptions {
  database: Database;
  /** The app that gives workspaces their GitHub credentials, or null if there is none. */
  github: GitHubApp | null;
  syncs: WorkspaceSyncCoordinator;
  /** Does nothing by default. */
  onWorkspaceWaiting?: OnWorkspaceWaiting;
}

/** Returns the app that only workspaces' pods reach, each with its own token. */
export function createInternalApp({
  database,
  github,
  syncs,
  onWorkspaceWaiting = () => undefined,
}: InternalAppOptions): Hono {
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
    const workspace = c.get('workspace');
    const isRecorded = await recordReport(database, workspace, body.value, onWorkspaceWaiting);
    return isRecorded ? c.json({ok: true}) : unauthorized(c);
  });

  routes.get('/messages', async c => {
    const messages: WorkspaceMessageListResponse = {
      messages: await listPendingMessages(database, c.get('workspace').id),
    };
    return c.json(messages);
  });

  routes.post('/messages/:messageId/ack', async c => {
    const messageId = c.req.param('messageId');
    switch (await ackMessage(database, c.get('workspace'), messageId)) {
      case 'acknowledged':
        return c.json({ok: true});
      case 'revoked':
        return unauthorized(c);
      case 'missing':
        return c.json(errorEnvelope('NOT_FOUND', `Message ${messageId} not found`), 404);
    }
  });

  routes.post('/git-credential', async c => {
    if (!github) {
      return c.json(errorEnvelope('GITHUB_NOT_CONFIGURED', 'Sofa has no GitHub App'), 503);
    }
    const body = await readBody(c, GitCredentialRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid credential request', body.errors);
    }

    const workspace = c.get('workspace');
    try {
      return c.json(await github.getCredential(workspace, body.value));
    } catch (error) {
      if (error instanceof InvalidRepoPathError) {
        const details = [{path: 'path', message: error.message}];
        return invalidBody(c, 'Invalid credential request', details);
      }
      if (error instanceof RepoForbiddenError) {
        return c.json(errorEnvelope('FORBIDDEN', error.message), 403);
      }
      if (error instanceof GitHubApiError) {
        log.error('No token from GitHub', {workspaceId: workspace.id, error});
        return c.json(errorEnvelope('GITHUB_API_ERROR', error.message), 502);
      }
      throw error;
    }
  });

  routes.get('/commands', async c => {
    const workspace = c.get('workspace');
    const command = await syncs.nextCommand(workspace.id, c.req.raw.signal);
    if (command) {
      return c.json(command);
    }
    if (syncs.isClosed) {
      c.header('Connection', 'close');
    }
    return c.body(null, 204);
  });

  routes.post('/commands/:id/result', async c => {
    const workspace = c.get('workspace');
    const body = await readBody(c, PodCommandResultSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid command result', body.errors);
    }
    const isSettled = syncs.settle(workspace.id, c.req.param('id'), body.value);
    return isSettled
      ? c.json({ok: true})
      : c.json(errorEnvelope('NOT_FOUND', 'No such command waits for a result'), 404);
  });

  const app = createApp('internal', {quietPaths: ['/internal/commands']});
  app.route('/internal', routes);
  return app;
}

function unauthorized(c: Context) {
  return c.json(errorEnvelope('UNAUTHORIZED', 'Unknown or revoked workspace token'), 401);
}
