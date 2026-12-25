import {
  CreateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceListResponse,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {invalidBody, readBody} from './request-body.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {findWorkspace, listWorkspaces, WorkspaceRefusedError} from './workspace-store.ts';

/** Returns the routes that list, read, create and remove workspaces. */
export function createWorkspaceRoutes(database: Database, manager: WorkspaceManager): Hono {
  const app = new Hono();

  app.get('/', async c => {
    const includeArchived = c.req.query('includeArchived') === 'true';
    const workspaces: WorkspaceListResponse = {
      workspaces: await listWorkspaces(database, {includeArchived}),
    };
    return c.json(workspaces);
  });

  app.post('/', async c => {
    const body = await readBody(c, CreateWorkspaceRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid workspace', body.errors);
    }

    let workspace: Workspace | null;
    try {
      workspace = await manager.create(body.value);
    } catch (error) {
      if (!(error instanceof WorkspaceRefusedError)) {
        throw error;
      }
      return c.json(errorEnvelope(error.code, error.message), 409);
    }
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

  app.delete('/:idOrName', async c => {
    const idOrName = c.req.param('idOrName');
    const workspace = await manager.remove(idOrName);
    return workspace ? c.json(workspace) : workspaceNotFound(c, idOrName);
  });

  return app;
}

function workspaceNotFound(c: Context, idOrName: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Workspace ${idOrName} not found`), 404);
}
