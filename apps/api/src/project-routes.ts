import {
  type ParseProjectResult,
  type Project,
  type ProjectListResponse,
  parseProjectConfig,
  type ValidationDetail,
} from '@sofa/contract';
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

/** Returns the routes that list, read, create, replace and delete projects. */
export function createProjectRoutes(database: Database): Hono {
  const app = new Hono();

  app.get('/', async c => {
    const projects: ProjectListResponse = {projects: await listProjects(database)};
    return c.json(projects);
  });

  app.post('/', async c => {
    const body = await readConfig(c);
    if (!body.ok) {
      return invalidProject(c, body.errors);
    }

    let project: Project;
    try {
      project = await createProject(database, body.config);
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
    const body = await readConfig(c);
    if (!body.ok) {
      return invalidProject(c, body.errors);
    }
    if (body.config.name !== name) {
      return invalidProject(c, [{path: 'name', message: 'Project name cannot be changed'}]);
    }

    const project = await replaceProject(database, body.config);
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

/** Reads the project in a request's body, or everything wrong with it. */
async function readConfig(c: Context): Promise<ParseProjectResult> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {ok: false, errors: [{path: '', message: 'Malformed JSON'}]};
  }
  return parseProjectConfig(body);
}

function invalidProject(c: Context, details: ValidationDetail[]) {
  return c.json(errorEnvelope('VALIDATION_ERROR', 'Invalid project', {details}), 400);
}

function projectNotFound(c: Context, name: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Project ${name} not found`), 404);
}
