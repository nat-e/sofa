import {
  CreateWorkspaceMessageRequestSchema,
  CreateWorkspaceRequestSchema,
  type WorkspaceConnectResponse,
  type WorkspaceListResponse,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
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
  WorkspaceNotFailedError,
  WorkspaceNotMessageableError,
  WorkspaceNotSleepableError,
  WorkspaceNotWakeableError,
} from './workspace-store.ts';

/** Returns the routes that read workspaces, change their state, and send them messages. */
export function createWorkspaceRoutes(database: Database, manager: WorkspaceManager): Hono {
  const app = new Hono();

  app.onError((error, c) => {
    const code = refusalCode(error);
    if (!code) {
      // The app that has these routes answers
      throw error;
    }
    return c.json(errorEnvelope(code, error.message), 409);
  });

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
    const message = await manager.sendMessage(idOrName, body.value.text);
    return message ? c.json(message, 201) : workspaceNotFound(c, idOrName);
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

/** Returns the code of an error that refuses a request, or null for a failure of the API. */
function refusalCode(error: Error): ApiErrorCode | null {
  if (error instanceof WorkspaceAlreadyExistsError) {
    return 'WORKSPACE_ALREADY_EXISTS';
  }
  if (error instanceof WorkspaceNotFailedError) {
    return 'WORKSPACE_NOT_FAILED';
  }
  if (error instanceof WorkspaceNotSleepableError) {
    return 'WORKSPACE_NOT_SLEEPABLE';
  }
  if (error instanceof WorkspaceNotWakeableError) {
    return 'WORKSPACE_NOT_WAKEABLE';
  }
  if (error instanceof WorkspaceNotMessageableError) {
    return 'WORKSPACE_NOT_MESSAGEABLE';
  }
  if (error instanceof SofaPausedError) {
    return 'SOFA_PAUSED';
  }
  if (error instanceof ProjectPausedError) {
    return 'PROJECT_PAUSED';
  }
  return null;
}

function workspaceNotFound(c: Context, idOrName: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Workspace ${idOrName} not found`), 404);
}
