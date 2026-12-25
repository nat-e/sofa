import {ProjectConfigSchema, type ProjectListResponse} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {
  createProject,
  deleteProject,
  findProject,
  listProjects,
  ProjectAlreadyExistsError,
  ProjectHasWorkspacesError,
  replaceProject,
} from './project-store.ts';
import {invalidBody, readBody} from './request-body.ts';

/** Returns the routes that list, read, create, replace and delete projects. */
export function createProjectRoutes(database: Database): Hono {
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

    const project = await replaceProject(database, body.value);
    return project ? c.json(project) : projectNotFound(c, name);
  });

  app.delete('/:name', async c => {
    const name = c.req.param('name');
    const isDeleted = await deleteProject(database, name);
    return isDeleted ? c.body(null, 204) : projectNotFound(c, name);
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
  return null;
}

function projectNotFound(c: Context, name: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Project ${name} not found`), 404);
}
