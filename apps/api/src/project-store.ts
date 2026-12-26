import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type PrepareState,
  type Project,
  type ProjectConfig,
  ProjectNameSchema,
  type ProjectSummary,
} from '@sofa/contract';
import {type Database, RESTRICT_VIOLATION, type Transaction, UNIQUE_VIOLATION} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';

/** An error thrown when a new project has the name of another one. */
export class ProjectAlreadyExistsError extends Error {
  override readonly name = 'ProjectAlreadyExistsError';
}

/** An error thrown when a project cannot be deleted, because it has workspaces. */
export class ProjectHasWorkspacesError extends Error {
  override readonly name = 'ProjectHasWorkspacesError';
}

/**
 * Returns all projects, ordered by name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listProjects(database: Database): Promise<ProjectSummary[]> {
  const rows = await database.run(async client =>
    client.orm.public.Project.select(
      'id',
      'name',
      'size',
      'paused',
      'preparedAt',
      'prepareError',
      'prepareRequest',
      'preparingRunId',
      'createdAt',
      'updatedAt',
    )
      .include('repos', repos => repos.count())
      .include('services', services => services.count())
      .include('previews', previews => previews.count())
      .orderBy(project => project.name.asc())
      .all(),
  );

  return rows.map(row => ({
    id: row.id,
    name: row.name,
    size: row.size,
    paused: row.paused,
    prepareError: row.prepareError,
    prepareState: prepareStateOf(row),
    ...isoDates(row),
    repoCount: row.repos,
    serviceCount: row.services,
    previewCount: row.previews,
  }));
}

/**
 * Returns a project, or null if there is none with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findProject(database: Database, name: string): Promise<Project | null> {
  // No project has an invalid name, and Postgres refuses some, such as those with NUL
  if (!ProjectNameSchema.safeParse(name).success) {
    return null;
  }
  return database.run(client => readProject(client, name));
}

/**
 * Stores a new project and returns it.
 *
 * @throws {ProjectAlreadyExistsError} If its name is taken.
 * @throws {DatabaseUnavailableError}
 */
export async function createProject(database: Database, config: ProjectConfig): Promise<Project> {
  try {
    return await database.run(client =>
      client.transaction(async tx => {
        const {id} = await tx.orm.public.Project.select('id').create({
          name: config.name,
          ...editableColumns(config),
        });
        await insertChildren(tx, id, config);
        const project = await readProject(tx, config.name);
        if (!project) {
          throw new Error(`Project ${config.name} is missing after its creation`);
        }
        return project;
      }),
    );
  } catch (error) {
    if (
      SqlQueryError.is(error) &&
      error.sqlState === UNIQUE_VIOLATION &&
      error.constraint === 'Project_name_key'
    ) {
      throw new ProjectAlreadyExistsError(`Project ${config.name} already exists`, {cause: error});
    }
    throw error;
  }
}

/**
 * Replaces the config of the project with the same name, all or nothing, and returns the project.
 * Returns null if there is none with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export function replaceProject(database: Database, config: ProjectConfig): Promise<Project | null> {
  return database.run(client =>
    client.transaction(async tx => {
      // Comes first, as it locks the project: a concurrent replacement waits here
      const project = await tx.orm.public.Project.where({name: config.name})
        .select('id')
        .updateFirst(editableColumns(config));
      if (!project) {
        return null;
      }

      const children = {projectId: project.id};
      await tx.orm.public.Repo.where(children).deleteAndCount();
      await tx.orm.public.Service.where(children).deleteAndCount();
      await tx.orm.public.Preview.where(children).deleteAndCount();
      await insertChildren(tx, project.id, config);
      return readProject(tx, config.name);
    }),
  );
}

/**
 * Deletes a project with its config. Returns whether there was one with this name.
 *
 * @throws {ProjectHasWorkspacesError} If it has workspaces, removed ones included.
 * @throws {DatabaseUnavailableError}
 */
export async function deleteProject(database: Database, name: string): Promise<boolean> {
  if (!ProjectNameSchema.safeParse(name).success) {
    return false;
  }
  try {
    const count = await database.run(client =>
      client.orm.public.Project.where({name}).deleteAndCount(),
    );
    return count > 0;
  } catch (error) {
    if (SqlQueryError.is(error) && error.sqlState === RESTRICT_VIOLATION) {
      throw new ProjectHasWorkspacesError(`Project ${name} has workspaces`, {cause: error});
    }
    throw error;
  }
}

/** Returns the columns of `Project` that the user can edit. */
function editableColumns(config: ProjectConfig) {
  return {
    size: config.size,
    setupCommand: config.setupCommand,
    devCommand: config.devCommand,
    instructions: config.instructions,
    secretName: config.secretName,
    readToolsUrl: config.readToolsUrl,
    writeToolsUrl: config.writeToolsUrl,
    maxWorkspaces: config.maxWorkspaces,
    paused: config.paused,
  };
}

/** Inserts a project's repos, services and previews, one query at a time as `tx` requires. */
async function insertChildren(
  tx: Transaction,
  projectId: string,
  {repos, services, previews}: ProjectConfig,
): Promise<void> {
  await tx.orm.public.Repo.createAndCount(
    repos.map(({name, url, defaultBranch, access}, position) => ({
      projectId,
      name,
      url,
      defaultBranch,
      access,
      position,
    })),
  );

  for (const {name, image, variables, mounts} of services) {
    const {id: serviceId} = await tx.orm.public.Service.select('id').create({
      projectId,
      name,
      image,
    });
    await tx.orm.public.ServiceVariable.createAndCount(
      Object.entries(variables).map(([variable, value]) => ({serviceId, name: variable, value})),
    );
    await tx.orm.public.ServiceMount.createAndCount(
      mounts.map(({path, folder}) => ({serviceId, path, folder})),
    );
  }

  await tx.orm.public.Preview.createAndCount(
    previews.map(({name, port}) => ({projectId, name, port})),
  );
}

/** Returns a project as the API shows it, or null if there is none with this name. */
export async function readProject(
  client: PostgresClient<Contract> | Transaction,
  name: string,
): Promise<Project | null> {
  const row = await client.orm.public.Project.where({name})
    .select(
      'id',
      'name',
      'size',
      'setupCommand',
      'devCommand',
      'instructions',
      'secretName',
      'readToolsUrl',
      'writeToolsUrl',
      'maxWorkspaces',
      'paused',
      'preparedAt',
      'prepareError',
      'prepareRequest',
      'preparingRunId',
      'createdAt',
      'updatedAt',
    )
    .include('repos', repos =>
      repos.select('name', 'url', 'defaultBranch', 'access').orderBy(repo => repo.position.asc()),
    )
    .include('services', services =>
      services
        .select('name', 'image')
        .include('variables', variables =>
          variables.select('name', 'value').orderBy(variable => variable.name.asc()),
        )
        .include('mounts', mounts =>
          mounts.select('path', 'folder').orderBy(mount => mount.path.asc()),
        )
        .orderBy(service => service.name.asc()),
    )
    .include('previews', previews =>
      previews.select('name', 'port').orderBy(preview => preview.name.asc()),
    )
    .first();
  if (!row) {
    return null;
  }

  // Without a spread, so that a column the API must not show cannot slip through
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    setupCommand: row.setupCommand,
    devCommand: row.devCommand,
    instructions: row.instructions,
    secretName: row.secretName,
    readToolsUrl: row.readToolsUrl,
    writeToolsUrl: row.writeToolsUrl,
    maxWorkspaces: row.maxWorkspaces,
    paused: row.paused,
    repos: row.repos,
    services: row.services.map(({variables, ...service}) => ({
      ...service,
      variables: Object.fromEntries(variables.map(({name: key, value}) => [key, value])),
    })),
    previews: row.previews,
    prepareError: row.prepareError,
    prepareState: prepareStateOf(row),
    ...isoDates(row),
  };
}

/** Returns what the preparation of a project's copy is up to. */
function prepareStateOf({
  preparingRunId,
  prepareRequest,
}: {
  preparingRunId: string | null;
  prepareRequest: string | null;
}): PrepareState {
  if (preparingRunId !== null) {
    return 'running';
  }
  return prepareRequest === null ? 'idle' : 'queued';
}

interface ProjectDates {
  preparedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Returns the dates of a project as JSON has them. */
function isoDates({preparedAt, createdAt, updatedAt}: ProjectDates) {
  return {
    preparedAt: preparedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}
