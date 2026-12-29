import {
  PrepareProjectRequestSchema,
  ProjectConfigSchema,
  type ProjectListResponse,
  type ProjectSecretListResponse,
  SetProjectSecretRequestSchema,
  VariableNameSchema,
  validationDetails,
} from '@sofa/contract';
import {type Context, Hono} from 'hono';
import {type ApiErrorCode, errorEnvelope} from './app.ts';
import type {Database} from './database.ts';
import {listSecrets, removeSecret, setSecret} from './project-secrets.ts';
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

interface ProjectRoutesOptions {
  database: Database;
  workspaces: WorkspaceManager;
  schedules: ScheduleManager;
  /** The key that the secrets of projects are encrypted with. */
  encryptionKey: Buffer;
}

/**
 * Returns the routes that list, read, create, replace, pause, resume, prepare and delete projects, and
 * those that list, set and delete their secrets.
 */
export function createProjectRoutes({
  database,
  workspaces,
  schedules,
  encryptionKey,
}: ProjectRoutesOptions): Hono {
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

  app.delete('/:name', async c => {
    const name = c.req.param('name');
    const scheduleIds = await deleteProject(database, name);
    if (!scheduleIds) {
      return projectNotFound(c, name);
    }
    await schedules.applyChanges(scheduleIds);
    return c.body(null, 204);
  });

  app.get('/:name/secrets', async c => {
    const name = c.req.param('name');
    const project = await findProject(database, name);
    if (!project) {
      return projectNotFound(c, name);
    }
    const secrets: ProjectSecretListResponse = {secrets: await listSecrets(database, project.id)};
    return c.json(secrets);
  });

  app.put('/:name/secrets/:secret', async c => {
    const {name, secret: secretName} = c.req.param();
    const refusal = refuseSecretName(c, secretName);
    if (refusal) {
      return refusal;
    }
    const body = await readBody(c, SetProjectSecretRequestSchema);
    if (!body.ok) {
      return invalidBody(c, 'Invalid secret', body.errors);
    }

    const project = await findProject(database, name);
    const secret =
      project &&
      (await setSecret(database, encryptionKey, project.id, secretName, body.value.value));
    return secret ? c.json(secret) : projectNotFound(c, name);
  });

  app.delete('/:name/secrets/:secret', async c => {
    const {name, secret: secretName} = c.req.param();
    const refusal = refuseSecretName(c, secretName);
    if (refusal) {
      return refusal;
    }
    const project = await findProject(database, name);
    if (!project) {
      return projectNotFound(c, name);
    }
    const secret = await removeSecret(database, project.id, secretName);
    return secret
      ? c.json(secret)
      : c.json(errorEnvelope('NOT_FOUND', `Project ${name} has no secret ${secretName}`), 404);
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

/** Returns the answer to a request with an invalid name of a secret, or null for a valid one. */
function refuseSecretName(c: Context, secretName: string) {
  const {error} = VariableNameSchema.safeParse(secretName);
  if (!error) {
    return null;
  }
  // Without the name, which can be a value that was typed in the wrong place
  const details = validationDetails(error).map(({message}) => ({path: 'name', message}));
  return invalidBody(c, 'Invalid secret', details);
}

function projectNotFound(c: Context, name: string) {
  return c.json(errorEnvelope('NOT_FOUND', `Project ${name} not found`), 404);
}
