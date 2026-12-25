import {type Project, ProjectConfigSchema, type ProjectListResponse} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {errorEnvelope} from './app.ts';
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

  app.get('/', async c => {
    const projects: ProjectListResponse = {projects: await listProjects(database)};
    return c.json(projects);
  });

  app.post('/', async c => {
    const body = await readBody(c, ProjectConfigSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid project', body.errors);
    }

    let project: Project;
    try {
      project = await createProject(database, body.value);
    } catch (error) {
      if (!(error instanceof ProjectAlreadyExistsError)) {
        throw error;
      }
      return c.json(errorEnvelope('PROJECT_ALREADY_EXISTS', error.message), 409);
    }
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
    let isDeleted: boolean;
    try {
      isDeleted = await deleteProject(database, name);
    } catch (error) {
      if (!(error instanceof ProjectHasWorkspacesError)) {
        throw error;
      }
      return c.json(errorEnvelope('PROJECT_HAS_WORKSPACES', error.message), 409);
    }
    return isDeleted ? c.body(null, 204) : projectNotFound(c, name);
  });

  return app;
}

function projectNotFound(c: Context, name: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Project ${name} not found`), 404);
}
