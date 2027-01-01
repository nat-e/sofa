import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type PrepareState,
  type Project,
  type ProjectConfig,
  ProjectNameSchema,
  type ProjectSummary,
  type Resources,
} from '@sofa/contract';
import {type Database, type Transaction, UNIQUE_VIOLATION} from './database.ts';
import type {Contract} from './prisma/contract.d.ts';

/** An error thrown when a new project has the name of another one. */
export class ProjectAlreadyExistsError extends Error {
  override readonly name = 'ProjectAlreadyExistsError';
}

/** An error thrown when a project cannot be deleted, because some of its workspaces are not removed. */
export class ProjectHasWorkspacesError extends Error {
  override readonly name = 'ProjectHasWorkspacesError';
}

/** An error thrown when a project cannot be deleted, because a prepare of its copy runs. */
export class ProjectPreparingError extends Error {
  override readonly name = 'ProjectPreparingError';
}

/** An error thrown when a project has nothing to prepare. */
export class ProjectNotPreparableError extends Error {
  override readonly name = 'ProjectNotPreparableError';
}

/** The columns of a project while no prepare runs. Setting them revokes the token of the last one. */
export const STOPPED_PREPARE = {
  preparingRunId: null,
  preparingStartedAt: null,
  prepareTokenHash: null,
} as const;

/** Returns whether a prepared copy of a project would have anything in it. */
export function isPreparable({
  repos,
  services,
  setupCommand,
}: {
  repos: readonly unknown[];
  services: readonly unknown[];
  setupCommand: string | null;
}): boolean {
  return repos.length > 0 || services.length > 0 || setupCommand !== null;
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
      'cpuRequest',
      'memoryRequest',
      'cpuLimit',
      'memoryLimit',
      'storage',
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
    resources: toResources(row),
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
 * Returns the projects that have Metorial, ordered by name, with its URL.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listMetorialProjects(
  database: Database,
): Promise<Array<{name: string; metorialUrl: string}>> {
  const rows = await database.run(async client =>
    client.orm.public.Project.where(({metorialUrl}) => metorialUrl.isNotNull())
      .select('name', 'metorialUrl')
      .orderBy(project => project.name.asc())
      .all(),
  );
  return rows.flatMap(({name, metorialUrl}) => (metorialUrl === null ? [] : [{name, metorialUrl}]));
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
 * Replaces the config of the project with the same name, all or nothing. Ends a prepare that runs, as
 * it uses the old config. Returns the project, and the prepare this ended or null, or only null if
 * there is no project with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export function replaceProject(
  database: Database,
  config: ProjectConfig,
): Promise<{project: Project; endedRunId: string | null} | null> {
  return database.run(client =>
    client.transaction(async tx => {
      // Comes first, as it locks the project: a concurrent replacement waits here
      const locked = await tx.orm.public.Project.where({name: config.name})
        .select('id', 'preparingRunId')
        .forUpdate()
        .first();
      if (!locked) {
        return null;
      }
      await tx.orm.public.Project.where({id: locked.id}).updateAndCount({
        ...editableColumns(config),
        ...STOPPED_PREPARE,
        ...(isPreparable(config) ? {} : {prepareRequest: null}),
      });

      const children = {projectId: locked.id};
      await tx.orm.public.Repo.where(children).deleteAndCount();
      await tx.orm.public.Service.where(children).deleteAndCount();
      await tx.orm.public.Preview.where(children).deleteAndCount();
      await insertChildren(tx, locked.id, config);
      const project = await readProject(tx, config.name);
      return project && {project, endedRunId: locked.preparingRunId};
    }),
  );
}

/**
 * Pauses a project, or ends its pause. Returns it and whether it was paused before, or null if there
 * is none with this name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function setProjectPaused(
  database: Database,
  name: string,
  paused: boolean,
): Promise<{project: Project; wasPaused: boolean} | null> {
  // No project has an invalid name, and Postgres refuses some, such as those with NUL
  if (!ProjectNameSchema.safeParse(name).success) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      const locked = await tx.orm.public.Project.where({name})
        .select('id', 'paused')
        .forUpdate()
        .first();
      if (!locked) {
        return null;
      }
      if (locked.paused !== paused) {
        await tx.orm.public.Project.where({id: locked.id}).updateAndCount({paused});
      }
      const project = await readProject(tx, name);
      return project && {project, wasPaused: locked.paused};
    }),
  );
}

/**
 * Deletes a project with its config, secrets, schedules, event rules and removed workspaces. Returns the IDs of
 * these schedules, which must no longer be triggered, or null if there is no project with this name. The
 * reconciler then deletes its prepared copy.
 *
 * @throws {ProjectHasWorkspacesError} If it has workspaces that are not removed.
 * @throws {ProjectPreparingError} If a prepare of its copy runs.
 * @throws {DatabaseUnavailableError}
 */
export async function deleteProject(database: Database, name: string): Promise<string[] | null> {
  if (!ProjectNameSchema.safeParse(name).success) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      // Locked, so that no prepare starts, and no schedule or workspace is created meanwhile
      const project = await tx.orm.public.Project.where({name})
        .select('id', 'preparingRunId')
        .forUpdate()
        .first();
      if (!project) {
        return null;
      }
      if (project.preparingRunId !== null) {
        throw new ProjectPreparingError(`A prepare of project ${name} is running`);
      }
      const children = {projectId: project.id};
      const open = await tx.orm.public.Workspace.where(children)
        .where(({state}) => state.neq('archived'))
        .select('name')
        .orderBy(workspace => workspace.name.asc())
        .all();
      if (open.length > 0) {
        const names = open.map(workspace => workspace.name).join(', ');
        throw new ProjectHasWorkspacesError(
          `Project ${name} still has workspaces. Remove them first: ${names}`,
        );
      }

      const schedules = await tx.orm.public.Schedule.where(children).select('id').all();
      // Never brought back, so they are all still archived
      await tx.orm.public.Workspace.where({...children, state: 'archived'}).deleteAndCount();
      await tx.orm.public.Project.where({id: project.id}).deleteAndCount();
      return schedules.map(({id}) => id);
    }),
  );
}

/** Returns the columns of `Project` that the user can edit. */
function editableColumns(config: ProjectConfig) {
  const {requests, limits, storage} = config.resources;
  return {
    cpuRequest: requests.cpu,
    memoryRequest: requests.memory,
    cpuLimit: limits.cpu,
    memoryLimit: limits.memory,
    storage,
    setupCommand: config.setupCommand,
    devCommand: config.devCommand,
    instructions: config.instructions,
    metorialUrl: config.metorialUrl,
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
      'cpuRequest',
      'memoryRequest',
      'cpuLimit',
      'memoryLimit',
      'storage',
      'setupCommand',
      'devCommand',
      'instructions',
      'metorialUrl',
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
    resources: toResources(row),
    setupCommand: row.setupCommand,
    devCommand: row.devCommand,
    instructions: row.instructions,
    metorialUrl: row.metorialUrl,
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

interface ResourceColumns {
  cpuRequest: string;
  memoryRequest: string;
  cpuLimit: string | null;
  memoryLimit: string;
  storage: string;
}

/** Returns the resources of a project's workspaces as the API shows them. */
function toResources(row: ResourceColumns): Resources {
  return {
    requests: {cpu: row.cpuRequest, memory: row.memoryRequest},
    limits: {cpu: row.cpuLimit, memory: row.memoryLimit},
    storage: row.storage,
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
