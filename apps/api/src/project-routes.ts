import {
  PrepareProjectRequestSchema,
  ProjectConfigSchema,
  type ProjectListResponse,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import type {IdentityEnv} from './identity.ts';
import {
  createProject,
  deleteProject,
  findProject,
  listProjects,
  ProjectAlreadyExistsError,
  ProjectHasWorkspacesError,
  ProjectNotPreparableError,
  ProjectPreparingError,
} from './project-store.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {invalidBody, readBody} from './request-body.ts';
import type {ScheduleManager} from './schedule-manager.ts';
import type {WorkspaceManager} from './workspace-manager.ts';

/**
 * Returns the routes that list, read, create, replace, pause, resume, prepare and delete projects, and
 * open their desks.
 */
export function createProjectRoutes(
  database: Database,
  workspaces: WorkspaceManager,
  schedules: ScheduleManager,
): Hono<IdentityEnv> {
  const app = new Hono<IdentityEnv>();

  app.onError((error, c) => {
    const code = refusalCode(error);
    if (!code) {
      // The app that has these routes answers
      throw error;
    }
    return c.json(errorEnvelope(code, error.message), 409);
  });

  app.get('/', async c => {
    const projects: ProjectListResponse = {projects: await listProjects(database)};
    return c.json(projects);
  });

  app.post('/', async c => {
    const body = await readBody(c, ProjectConfigSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid project', body.errors);
    }

    const project = await createProject(database, body.value);
    return c.json(project, 201, {Location: `/v1/projects/${project.name}`});
  });

  app.get('/:name', async c => {
    const name = c.req.param('name');
    const project = await findProject(database, name);
    return project ? c.json(project) : projectNotFound(c, name);
  });

  app.put('/:name', async c => {
    const name = c.req.param('name');
    const body = await readBody(c, ProjectConfigSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid project', body.errors);
    }
    if (body.value.name !== name) {
      return invalidBody(c, 'Invalid project', [
        {path: 'name', message: 'Project name cannot be changed'},
      ]);
    }

    const project = await workspaces.replaceProject(body.value);
    return project ? c.json(project) : projectNotFound(c, name);
  });

  app.post('/:name/pause', async c => {
    const name = c.req.param('name');
    const project = await workspaces.setProjectPaused(name, /* paused= */ true);
    return project ? c.json(project) : projectNotFound(c, name);
  });

  app.post('/:name/resume', async c => {
    const name = c.req.param('name');
    const project = await workspaces.setProjectPaused(name, /* paused= */ false);
    return project ? c.json(project) : projectNotFound(c, name);
  });

  app.post('/:name/prepare', async c => {
    const name = c.req.param('name');
    const body = await readBody(c, PrepareProjectRequestSchema, {emptyValue: {}});
    if (!body.ok) {
      return invalidBody(c, 'Invalid prepare request', body.errors);
    }

    const project = await workspaces.prepareProject(name, body.value);
    return project ? c.json(project, 202) : projectNotFound(c, name);
  });

  app.post('/:name/desk', async c => {
    const name = c.req.param('name');
    const desk = await workspaces.openDesk(name, c.get('user')?.id ?? null);
    if (!desk) {
      return projectNotFound(c, name);
    }
    const {workspace, isCreated} = desk;
    return isCreated
      ? c.json(workspace, 201, {Location: `/v1/workspaces/${workspace.name}`})
      : c.json(workspace);
  });

  app.delete('/:name', async c => {
    const name = c.req.param('name');
    const scheduleIds = await deleteProject(database, name);
    if (!scheduleIds) {
      return projectNotFound(c, name);
    }
    await schedules.applyChanges(scheduleIds);
    return c.body(null, 204);
  });

  return app;
}

/** Returns the code of an error that refuses a request, or null for a failure of the API. */
function refusalCode(error: Error): ApiErrorCode | null {
  if (error instanceof ProjectAlreadyExistsError) {
    return 'PROJECT_ALREADY_EXISTS';
  }
  if (error instanceof ProjectHasWorkspacesError) {
    return 'PROJECT_HAS_WORKSPACES';
  }
  if (error instanceof ProjectPreparingError) {
    return 'PROJECT_PREPARING';
  }
  if (error instanceof ProjectNotPreparableError) {
    return 'PROJECT_NOT_PREPARABLE';
  }
  if (error instanceof WorkspaceRefusalError) {
    return error.code;
  }
  return null;
}

function projectNotFound(c: Context, name: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Project ${name} not found`), 404);
}
