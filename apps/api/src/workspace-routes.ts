import {
  CreateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceConnectResponse,
  type WorkspaceListResponse,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {invalidBody, readBody} from './request-body.ts';
import {
  type WorkspaceManager,
  WorkspaceNotRunningError,
  WorkspaceUnreachableError,
} from './workspace-manager.ts';
import {
  findWorkspace,
  listWorkspaces,
  ProjectPausedError,
  SofaPausedError,
  WorkspaceAlreadyExistsError,
} from './workspace-store.ts';

/** Returns the routes that list, read, create, connect to and remove workspaces. */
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
      if (error instanceof WorkspaceAlreadyExistsError) {
        return c.json(errorEnvelope('WORKSPACE_ALREADY_EXISTS', error.message), 409);
      }
      if (error instanceof SofaPausedError) {
        return c.json(errorEnvelope('SOFA_PAUSED', error.message), 409);
      }
      if (error instanceof ProjectPausedError) {
        return c.json(errorEnvelope('PROJECT_PAUSED', error.message), 409);
      }
      throw error;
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

  app.get('/:idOrName/connect', async c => {
    const idOrName = c.req.param('idOrName');
    let target: WorkspaceConnectResponse | null;
    try {
      target = await manager.connect(idOrName);
    } catch (error) {
      if (error instanceof WorkspaceNotRunningError) {
        return c.json(errorEnvelope('WORKSPACE_NOT_RUNNING', error.message), 409);
      }
      if (error instanceof WorkspaceUnreachableError) {
        return c.json(errorEnvelope('WORKSPACE_UNREACHABLE', error.message), 503);
      }
      throw error;
    }
    return target ? c.json(target) : workspaceNotFound(c, idOrName);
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
