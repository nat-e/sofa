import {
  CreateWorkspaceMessageRequestSchema,
  CreateWorkspaceRequestSchema,
  isAutonomousKind,
  ProjectNameSchema,
  validationDetails,
  WorkspaceLinkInputSchema,
  type WorkspaceListResponse,
  WorkspaceStateSchema,
  type WorkspaceUrlsResponse,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import type {ContentfulStatusCode} from 'hono/utils/http-status';
import {z} from 'zod';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {
  type PodCommandCoordinator,
  WorkspaceSyncFailedError,
  WorkspaceSyncTimeoutError,
} from './pod-commands.ts';
import {buildPreviewUrls} from './preview-url.ts';
import {describeAutonomousKind, WorkspaceRefusalError} from './refusal.ts';
import {invalidBody, readBody} from './request-body.ts';
import {type WorkspaceManager, WorkspaceUnreachableError} from './workspace-manager.ts';
import {
  dismissWorkspace,
  findWorkspace,
  findWorkspacePreviews,
  linkWorkspace,
  listWorkspaces,
  unlinkWorkspace,
} from './workspace-store.ts';

/** The filters of `GET /v1/workspaces`. A `state` counts more than `includeArchived`. */
const WorkspaceQuerySchema = z.object({
  state: WorkspaceStateSchema.optional(),
  project: ProjectNameSchema.optional(),
});

/**
 * Returns the routes that read workspaces, change their state, sync them, send them messages, link them
 * to what they are about, and return the URLs of their previews under `previewDomain`.
 */
export function createWorkspaceRoutes(
  database: Database,
  manager: WorkspaceManager,
  podCommands: PodCommandCoordinator,
  previewDomain?: string,
): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    const refusal = findRefusal(error);
    if (!refusal) {
      // The app that has these routes answers
      throw error;
    }
    const [status, code] = refusal;
    return c.json(errorEnvelope(code, error.message), status);
  });

  app.get('/', async c => {
    const includeArchived = c.req.query('includeArchived') === 'true';
    const query = WorkspaceQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      return invalidBody(c, 'Invalid query', validationDetails(query.error));
    }
    const workspaces: WorkspaceListResponse = {
      workspaces: await listWorkspaces(database, {includeArchived, ...query.data}),
    };
    return c.json(workspaces);
  });

  app.post('/', async c => {
    const body = await readBody(c, CreateWorkspaceRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid workspace', body.errors);
    }

    const workspace = await manager.create(body.value);
    if (!workspace) {
      return c.json(errorEnvelope('NOT_FOUND', `Project ${body.value.project} not found`), 404);
    }
    return c.json(workspace, 201, {Location: `/v1/workspaces/${workspace.name}`});
  });

  app.get('/:idOrName', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await findWorkspace(database, idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.get('/:idOrName/connect', async c => {
    const idOrName = c.req.param('idOrName');
    const target = await manager.connect(idOrName);
    return target ? c.json(target) : workspaceNotFound(c, idOrName);
  });

  // Apart from the workspace itself, which the CLI keeps in a cache: the URLs are secrets
  app.get('/:idOrName/urls', async c => {
    if (previewDomain === undefined) {
      return c.json(errorEnvelope('PREVIEW_NOT_CONFIGURED', 'Sofa has no preview domain'), 503);
    }
    const idOrName = c.req.param('idOrName');
    const workspace = await findWorkspacePreviews(database, idOrName);
    if (!workspace) {
      return workspaceNotFound(c, idOrName);
    }
    const {id, name, state, previewToken, previews} = workspace;
    if (state === 'archived') {
      return c.json(errorEnvelope('WORKSPACE_ARCHIVED', `Workspace ${name} was removed`), 409);
    }
    const urls: WorkspaceUrlsResponse = {
      workspaceId: id,
      name,
      state,
      previews: buildPreviewUrls(previews, previewToken, previewDomain),
    };
    return c.json(urls);
  });

  app.post('/:idOrName/sleep', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.sleep(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.post('/:idOrName/wake', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.wake(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.post('/:idOrName/messages', async c => {
    const body = await readBody(c, CreateWorkspaceMessageRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid message', body.errors);
    }
    const idOrName = c.req.param('idOrName');
    const message = await manager.sendMessage(idOrName, body.value.text, {source: 'user'});
    return message ? c.json(message, 201) : workspaceNotFound(c, idOrName);
  });

  app.post('/:idOrName/links', async c => {
    const body = await readBody(c, WorkspaceLinkInputSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid link', body.errors);
    }
    const idOrName = c.req.param('idOrName');
    const link = await linkWorkspace(database, idOrName, body.value);
    return link ? c.json(link, 201) : workspaceNotFound(c, idOrName);
  });

  app.delete('/:idOrName/links/:linkId', async c => {
    const {idOrName, linkId} = c.req.param();
    const link = await unlinkWorkspace(database, idOrName, linkId);
    return link
      ? c.json(link)
      : c.json(errorEnvelope('NOT_FOUND', `Link ${linkId} of ${idOrName} not found`), 404);
  });

  app.post('/:idOrName/sync', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await findWorkspace(database, idOrName);
    if (!workspace) {
      return workspaceNotFound(c, idOrName);
    }
    const {id, name, kind, state} = workspace;
    // It has no tmux or Pi tab to reload
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_SYNCABLE',
        `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot sync`,
      );
    }
    if (state !== 'running') {
      throw new WorkspaceRefusalError('WORKSPACE_NOT_RUNNING', `Workspace ${name} is ${state}`);
    }
    return c.json(await podCommands.requestSync(id, name));
  });

  app.post('/:idOrName/approve', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.approve(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.post('/:idOrName/dismiss', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await dismissWorkspace(database, idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.post('/:idOrName/retry', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.retry(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  app.delete('/:idOrName', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.remove(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  return app;
}

/** Returns the status and code that answer an error, or null for a failure of the API. */
function findRefusal(error: Error): [ContentfulStatusCode, ApiErrorCode] | null {
  if (error instanceof WorkspaceRefusalError) {
    return [409, error.code];
  }
  if (error instanceof WorkspaceSyncFailedError) {
    return [502, 'WORKSPACE_SYNC_FAILED'];
  }
  if (error instanceof WorkspaceUnreachableError) {
    return [503, 'WORKSPACE_UNREACHABLE'];
  }
  if (error instanceof WorkspaceSyncTimeoutError) {
    return [504, 'WORKSPACE_SYNC_TIMEOUT'];
  }
  return null;
}

function workspaceNotFound(c: Context, idOrName: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Workspace ${idOrName} not found`), 404);
}
