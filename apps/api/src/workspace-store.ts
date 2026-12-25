import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import {type PostgresClient, param} from '@prisma/orm-postgres/runtime';
import {
  type CreateWorkspaceRequest,
  type Project,
  type RepoAccess,
  type Workspace,
  WorkspaceIdSchema,
  type WorkspaceKind,
  WorkspaceRefSchema,
  type WorkspaceReport,
  type WorkspaceState,
} from '@sofa/contract';
import {
  ADVISORY_LOCKS,
  type Database,
  FOREIGN_KEY_VIOLATION,
  type SqlExecutor,
  sqlExecutor,
  type Transaction,
  UNIQUE_VIOLATION,
} from './database.ts';
import {log} from './log.ts';
import type {Preview} from './preview-url.ts';
import type {Contract} from './prisma/contract.d.ts';
import {findProject} from './project-store.ts';
import {getOrCreateSettings} from './settings-store.ts';

type Client = PostgresClient<Contract>;

/** The states of workspaces with a pod. Each takes a slot, and its pod's token is valid. */
const ACTIVE_STATES = ['starting', 'running', 'sleeping'] as const;

type ActiveState = (typeof ACTIVE_STATES)[number];

/** The changes of version between the start that creates a pod and each state that keeps it. */
const VERSIONS_SINCE_START: Record<ActiveState, number> = {starting: 0, running: 1, sleeping: 2};

/** The fields that describe a workspace's agent, access to the API and SSH server without a pod. */
const STOPPED_AGENT = {
  agentState: 'idle',
  waitingFor: null,
  tokenHash: null,
  sshHostPublicKey: null,
} as const;

const MAX_DERIVED_NAME_LENGTH = 24;
const MAX_NAME_ATTEMPTS = 10;
const MAX_FAILURE_REASON_LENGTH = 500;

/** An error thrown when a new workspace has the name of another one. */
export class WorkspaceAlreadyExistsError extends Error {
  override readonly name = 'WorkspaceAlreadyExistsError';
}

/** An error thrown when a workspace cannot be retried, because it has not failed. */
export class WorkspaceNotFailedError extends Error {
  override readonly name = 'WorkspaceNotFailedError';
}

/** An error thrown when a workspace cannot be queued, because its project is paused. */
export class ProjectPausedError extends Error {
  override readonly name = 'ProjectPausedError';
}

/** An error thrown when a workspace cannot be queued, because Sofa is paused. */
export class SofaPausedError extends Error {
  override readonly name = 'SofaPausedError';
}

/** A workspace in one of its versions. Every change of state makes a new version. */
export interface WorkspaceVersion {
  id: string;
  version: number;
}

/** A workspace in one of its versions, with what the cluster should have for it. */
export interface WorkspaceSnapshot extends WorkspaceVersion {
  state: WorkspaceState;
  /** The time of the last change to anything about it, not only its version. */
  updatedAt: Date;
}

/** Returns whether a workspace keeps its pod in this state, which is undefined if it is missing. */
export function keepsPod(state: WorkspaceState | undefined): boolean {
  return ACTIVE_STATES.some(active => active === state);
}

/**
 * Returns whether a pod created for `startVersion` is the one a workspace needs now. One of an
 * earlier start is not, even if the workspace has another pod to come. One that does not say its
 * start, with null, is.
 */
export function isPodOfWorkspace(
  workspace: WorkspaceSnapshot | undefined,
  startVersion: number | null,
): boolean {
  const state = ACTIVE_STATES.find(active => active === workspace?.state);
  if (!workspace || !state) {
    return false;
  }
  return startVersion === null || startVersion === workspace.version - VERSIONS_SINCE_START[state];
}

/** Returns whether a workspace keeps its volume in this state, which is undefined if it is missing. */
export function keepsVolume(state: WorkspaceState | undefined): boolean {
  return state !== undefined && state !== 'archived' && state !== 'proposed';
}

/**
 * Returns the workspaces, newest first.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listWorkspaces(
  database: Database,
  {includeArchived}: {includeArchived: boolean},
): Promise<Workspace[]> {
  return database.run(async client => {
    const rows = await selectWorkspaces(client)
      .with(workspaces => !includeArchived && workspaces.where(({state}) => state.neq('archived')))
      .orderBy([workspace => workspace.createdAt.desc(), workspace => workspace.id.desc()])
      .all();
    return rows.map(row => toWorkspace(row));
  });
}

/**
 * Returns the versions of all workspaces, archived ones included.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listWorkspaceVersions(database: Database): Promise<WorkspaceSnapshot[]> {
  return database.run(async client =>
    client.orm.public.Workspace.select('id', 'version', 'state', 'updatedAt').all(),
  );
}

/**
 * Returns the workspace with this ID or name, or null if there is none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspace(
  database: Database,
  idOrName: string,
): Promise<Workspace | null> {
  const key = workspaceKey(idOrName);
  if (!key) {
    return null;
  }
  return database.run(async client => {
    const row = await selectWorkspaces(client).where(key).first();
    return row && toWorkspace(row);
  });
}

/** The part of a workspace that decides whether, and with which host key, to connect to it. */
interface WorkspaceSshHost {
  id: string;
  name: string;
  state: Workspace['state'];
  /** The host key its pod reported, or null if it has not. */
  sshHostPublicKey: string | null;
}

/**
 * Returns the SSH host key of the workspace with this ID or name, or null if there is no such
 * workspace.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findSshHost(
  database: Database,
  idOrName: string,
): Promise<WorkspaceSshHost | null> {
  const key = workspaceKey(idOrName);
  if (!key) {
    return null;
  }
  return database.run(client =>
    client.orm.public.Workspace.where(key)
      .select('id', 'name', 'state', 'sshHostPublicKey')
      .first(),
  );
}

/** A workspace with the addresses of its previews, which its token makes secret. */
interface WorkspacePreviews {
  id: string;
  name: string;
  state: WorkspaceState;
  previewToken: string;
  previews: Preview[];
}

/**
 * Returns the previews of the workspace with this ID or name, ordered by name, or null if there is no
 * such workspace.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspacePreviews(
  database: Database,
  idOrName: string,
): Promise<WorkspacePreviews | null> {
  const key = workspaceKey(idOrName);
  if (!key) {
    return null;
  }
  return database.run(async client => {
    const row = await selectPreviews(client).where(key).first();
    if (!row) {
      return null;
    }
    const {id, name, state, previewToken, project} = row;
    return {id, name, state, previewToken, previews: project?.previews ?? []};
  });
}

/** A workspace that the token of a preview's address belongs to. */
export interface PreviewedWorkspace extends WorkspaceSnapshot {
  name: string;
  previews: Preview[];
}

/**
 * Returns the workspace that a preview token belongs to, archived ones included, or null if there is
 * none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspaceByPreviewToken(
  database: Database,
  previewToken: string,
): Promise<PreviewedWorkspace | null> {
  const row = await database.run(client => selectPreviews(client).where({previewToken}).first());
  if (!row || !isSameToken(row.previewToken, previewToken)) {
    return null;
  }
  const {id, name, state, version, updatedAt, project} = row;
  return {id, name, state, version, updatedAt, previews: project?.previews ?? []};
}

/** Returns the query of workspaces with their previews. */
function selectPreviews(client: Client) {
  return client.orm.public.Workspace.select(
    'id',
    'name',
    'state',
    'version',
    'updatedAt',
    'previewToken',
  ).include('project', project =>
    project
      .select('id')
      .include('previews', previews =>
        previews.select('name', 'port').orderBy(preview => preview.name.asc()),
      ),
  );
}

/** Returns whether two tokens are equal, in a time that does not tell how much of them is. */
function isSameToken(stored: string, given: string): boolean {
  const a = Buffer.from(stored);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Stores a new workspace, which waits for a slot, and returns it. Returns null if its project does
 * not exist.
 *
 * @throws {WorkspaceAlreadyExistsError} If its name is taken.
 * @throws {SofaPausedError}
 * @throws {ProjectPausedError}
 * @throws {DatabaseUnavailableError}
 */
export async function createWorkspace(
  database: Database,
  {project: projectName, name, prompt}: CreateWorkspaceRequest,
): Promise<Workspace | null> {
  const project = await findProject(database, projectName);
  if (!project) {
    return null;
  }
  await checkNotPaused(database, project);

  if (name !== undefined) {
    return insertWorkspace(database, project, name, prompt);
  }
  const derivedName = deriveName(prompt ?? projectName);
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? '' : `-${randomBytes(2).toString('hex')}`;
    try {
      return await insertWorkspace(database, project, `${derivedName}${suffix}`, prompt);
    } catch (error) {
      if (!(error instanceof WorkspaceAlreadyExistsError) || attempt === MAX_NAME_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/** Throws a `SofaPausedError` or `ProjectPausedError` if workspaces of a project must not start. */
async function checkNotPaused(database: Database, project: Project): Promise<void> {
  if ((await getOrCreateSettings(database)).paused) {
    throw new SofaPausedError('Sofa is paused');
  }
  if (project.paused) {
    throw new ProjectPausedError(`Project ${project.name} is paused`);
  }
}

/** Returns a workspace's name made from the start of a text. */
function deriveName(text: string): string {
  const name = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, MAX_DERIVED_NAME_LENGTH)
    .replace(/-$/, '');
  return name || 'ws';
}

/** Stores a new workspace and returns it, or null if its project was deleted meanwhile. */
async function insertWorkspace(
  database: Database,
  project: Project,
  name: string,
  prompt?: string,
): Promise<Workspace | null> {
  try {
    return await database.run(client =>
      client.transaction(async tx => {
        const {id} = await tx.orm.public.Workspace.select('id').create({
          projectId: project.id,
          name,
          prompt: prompt ?? null,
          previewToken: randomBytes(16).toString('hex'),
          lastActiveAt: new Date(),
        });
        await tx.orm.public.WorkspaceBranch.createAndCount(
          project.repos.map(repo => ({
            workspaceId: id,
            repo: repo.name,
            branch: repo.access === 'read' ? repo.defaultBranch : `sofa/${name}`,
          })),
        );
        const row = await selectWorkspaces(tx).where({id}).first();
        if (!row) {
          throw new Error(`Workspace ${name} is missing after its creation`);
        }
        return toWorkspace(row);
      }),
    );
  } catch (error) {
    if (
      SqlQueryError.is(error) &&
      error.sqlState === UNIQUE_VIOLATION &&
      error.constraint === 'Workspace_name_key'
    ) {
      throw new WorkspaceAlreadyExistsError(
        `Workspace ${name} already exists. Removed workspaces keep their name`,
        {cause: error},
      );
    }
    if (
      SqlQueryError.is(error) &&
      error.sqlState === FOREIGN_KEY_VIOLATION &&
      error.constraint === 'Workspace_projectId_fkey'
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Queues a failed workspace again, and returns it, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceNotFailedError}
 * @throws {SofaPausedError}
 * @throws {ProjectPausedError}
 * @throws {DatabaseUnavailableError}
 */
export async function retryWorkspace(
  database: Database,
  idOrName: string,
): Promise<Workspace | null> {
  const workspace = await findWorkspace(database, idOrName);
  if (!workspace) {
    return null;
  }
  const {id, name, state} = workspace;
  // Comes before the pauses, which do not matter to a workspace that cannot be retried
  if (state !== 'failed') {
    throw new WorkspaceNotFailedError(`Workspace ${name} has not failed`);
  }
  const project = await findProject(database, workspace.project);
  if (!project) {
    return null;
  }
  await checkNotPaused(database, project);

  const retried = await database.run(client =>
    client.transaction(async tx => {
      const updated = await tx.orm.public.Workspace.where({id, state: 'failed'})
        .select('id')
        .updateFirst(({version}, {fns}) => ({
          ...STOPPED_AGENT,
          state: 'queued',
          failureReason: null,
          lastActiveAt: new Date(),
          version: fns.raw`${version} + 1`.returns('pg/int4@1'),
        }));
      const row = updated && (await selectWorkspaces(tx).where({id}).first());
      return row && toWorkspace(row);
    }),
  );
  // It may have been retried or archived meanwhile
  if (!retried) {
    throw new WorkspaceNotFailedError(`Workspace ${name} has not failed`);
  }
  return retried;
}

/** A workspace that can fail, in the version and state it was seen in. */
export interface FailableWorkspace extends WorkspaceVersion {
  state: 'starting' | 'running';
}

/** The failure of a workspace that was `starting` or `running`. */
export interface WorkspaceFailedEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
  failureReason: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a failure. Called once for each. */
export type OnWorkspaceFailed = (event: WorkspaceFailedEvent) => Promise<void> | void;

/**
 * Marks a workspace as failed, which frees its slot, revokes its token and host key, and tells
 * `onWorkspaceFailed`. Its volume stays, for a retry. Returns false, and does nothing, if its state
 * or version has changed. An error of `onWorkspaceFailed` is only logged.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function markWorkspaceFailed(
  database: Database,
  {id, version, state}: FailableWorkspace,
  failureReason: string,
  onWorkspaceFailed: OnWorkspaceFailed,
): Promise<boolean> {
  const reason = toSingleLine(failureReason);
  const failed = await database.run(client =>
    client.transaction(async tx => {
      const count = await tx.orm.public.Workspace.where({id, version, state}).updateAndCount({
        ...STOPPED_AGENT,
        state: 'failed',
        failureReason: reason,
        version: version + 1,
      });
      return count > 0
        ? tx.orm.public.Workspace.where({id}).select('name').include('project').first()
        : null;
    }),
  );
  if (!failed) {
    return false;
  }

  try {
    await onWorkspaceFailed({
      workspaceId: id,
      workspaceName: failed.name,
      projectName: failed.project.name,
      failureReason: reason,
      occurredAt: new Date(),
    });
  } catch (error) {
    log.error('Workspace failure not announced', {workspaceId: id, error});
  }
  return true;
}

/** Logs the failure of a workspace. */
export function logWorkspaceFailure({
  workspaceId,
  workspaceName,
  projectName,
  failureReason,
}: WorkspaceFailedEvent): void {
  log.error('Workspace failed', {workspaceId, workspaceName, projectName, failureReason});
}

/** Returns a reason that fits a line of a terminal, which control characters could command. */
function toSingleLine(reason: string): string {
  return reason
    .replaceAll(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_FAILURE_REASON_LENGTH);
}

/**
 * Archives a workspace, which revokes its token and host key. Returns the workspace and whether this
 * call archived it, or null if there is none with this ID or name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function archiveWorkspace(
  database: Database,
  idOrName: string,
): Promise<{workspace: Workspace; isChanged: boolean} | null> {
  const key = workspaceKey(idOrName);
  if (!key) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      const archived = await tx.orm.public.Workspace.where(key)
        .where(({state}) => state.neq('archived'))
        .select('id')
        .updateFirst((workspace, {fns}) => ({
          state: 'archived',
          tokenHash: null,
          sshHostPublicKey: null,
          version: fns.raw`${workspace.version} + 1`.returns('pg/int4@1'),
        }));
      const row = await selectWorkspaces(tx).where(key).first();
      return row && {workspace: toWorkspace(row), isChanged: archived !== null};
    }),
  );
}

/**
 * Gives the free slots to the workspaces that have waited longest, which are then `starting`. A
 * workspace that must wait for its size or its project does not hold up the others. Calls `onStarting`
 * for each, with the transaction that changes it.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function fillSlots(
  database: Database,
  onStarting: (transaction: SqlExecutor, workspace: WorkspaceVersion) => Promise<void>,
): Promise<void> {
  const {paused, maxLargeWorkspaces} = await getOrCreateSettings(database);
  if (paused) {
    return;
  }

  await database.run(client =>
    client.transaction(async tx => {
      // Held until the end of the transaction
      const lockKey = param(ADVISORY_LOCKS.fillSlots, {codecId: 'pg/int4@1'});
      await tx.execute(
        tx.raw.sql`SELECT pg_advisory_xact_lock(${lockKey})`.affectedCount().build(),
      );

      const active = await tx.orm.public.Workspace.where(({state}) => state.in(ACTIVE_STATES))
        .select('projectId')
        .include('project')
        .all();
      const activeCounts = new Map<string, number>();
      let largeCount = 0;
      const takeSlot = (projectId: string, size: Project['size']) => {
        activeCounts.set(projectId, (activeCounts.get(projectId) ?? 0) + 1);
        largeCount += size === 'large' ? 1 : 0;
      };
      for (const {projectId, project} of active) {
        takeSlot(projectId, project.size);
      }

      const queued = await tx.orm.public.Workspace.where({state: 'queued'})
        .select('id', 'version', 'projectId')
        .include('project')
        .orderBy([workspace => workspace.createdAt.asc(), workspace => workspace.id.asc()])
        .all();
      for (const {id, version, projectId, project} of queued) {
        const hasSlot =
          !project.paused &&
          (project.size !== 'large' || largeCount < maxLargeWorkspaces) &&
          (activeCounts.get(projectId) ?? 0) < (project.maxWorkspaces ?? Infinity);
        if (!hasSlot) {
          continue;
        }
        const starting: WorkspaceVersion = {id, version: version + 1};
        const count = await tx.orm.public.Workspace.where({
          id,
          version,
          state: 'queued',
        }).updateAndCount({state: 'starting', version: starting.version});
        // It may have been archived meanwhile
        if (count > 0) {
          takeSlot(projectId, project.size);
          await onStarting(sqlExecutor(tx), starting);
        }
      }
    }),
  );
}

/**
 * Returns a workspace that is still `starting` in this version, with the token of its previews, or
 * null if its state has changed since.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findStartingWorkspace(
  database: Database,
  {id, version}: WorkspaceVersion,
): Promise<{workspace: Workspace; previewToken: string} | null> {
  return database.run(async client => {
    const row = await selectWorkspaces(client).where({id, version, state: 'starting'}).first();
    return row && {workspace: toWorkspace(row), previewToken: row.previewToken};
  });
}

/**
 * Gives a workspace that is still `starting` in this version a new token, which replaces any earlier
 * one. Returns the token, which is not stored, or null if the workspace's state has changed since.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function issueToken(
  database: Database,
  {id, version}: WorkspaceVersion,
): Promise<string | null> {
  const token = randomBytes(32).toString('base64url');
  const count = await database.run(client =>
    client.orm.public.Workspace.where({id, version, state: 'starting'}).updateAndCount({
      tokenHash: hashToken(token),
      // Of the pod of an earlier attempt
      sshHostPublicKey: null,
    }),
  );
  return count > 0 ? token : null;
}

/** A workspace whose pod proved who it is with its token. */
export interface AuthenticatedWorkspace extends WorkspaceVersion {
  kind: WorkspaceKind;
  state: ActiveState;
  tokenHash: string;
  /** The repos of its project. */
  repos: Array<{url: string; access: RepoAccess}>;
}

/**
 * Returns the workspace that a token belongs to, or null if the token is unknown or revoked.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function authenticateWorkspace(
  database: Database,
  token: string,
): Promise<AuthenticatedWorkspace | null> {
  const hash = hashToken(token);
  const row = await database.run(client =>
    client.orm.public.Workspace.where({tokenHash: hash})
      .select('id', 'version', 'kind', 'state', 'tokenHash')
      .include('project', project =>
        project
          .select('id')
          .include('repos', repos =>
            repos.select('url', 'access').orderBy(repo => repo.position.asc()),
          ),
      )
      .first(),
  );
  if (!row?.tokenHash || !timingSafeEqual(Buffer.from(row.tokenHash), Buffer.from(hash))) {
    return null;
  }
  const state = ACTIVE_STATES.find(active => active === row.state);
  if (!state) {
    return null;
  }
  const {id, version, kind, tokenHash, project} = row;
  return {id, version, kind, state, tokenHash, repos: project?.repos ?? []};
}

/**
 * Stores what a workspace's pod reports. A `starting` workspace that is ready is then `running`, and
 * active.
 * Returns false if its token was revoked since it authenticated.
 *
 * @throws {DatabaseUnavailableError}
 */
export function recordReport(
  database: Database,
  {id, version, state, tokenHash}: AuthenticatedWorkspace,
  {
    ready = false,
    agentState,
    waitingFor = null,
    activity = false,
    sshHostPublicKey,
  }: WorkspaceReport,
): Promise<boolean> {
  return database.run(client =>
    client.transaction(async tx => {
      const workspaces = tx.orm.public.Workspace.where({id, tokenHash});
      const previous = await workspaces.select('agentState').forNoKeyUpdate().first();
      if (!previous) {
        return false;
      }

      const isActive = activity || agentState !== previous.agentState;
      await workspaces.updateAndCount({
        agentState,
        waitingFor: agentState === 'waiting' ? waitingFor : null,
        ...(isActive ? {lastActiveAt: new Date()} : {}),
        ...(sshHostPublicKey === undefined ? {} : {sshHostPublicKey}),
      });
      if (ready && state === 'starting') {
        await workspaces
          .where({state, version})
          .updateAndCount({state: 'running', version: version + 1, lastActiveAt: new Date()});
      }
      return true;
    }),
  );
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Returns the filter that finds a workspace by its ID or name, or null if it can be neither. */
function workspaceKey(idOrName: string): {id: string} | {name: string} | null {
  // No workspace has an invalid name, and Postgres refuses some, such as those with NUL
  if (!WorkspaceRefSchema.safeParse(idOrName).success) {
    return null;
  }
  return WorkspaceIdSchema.safeParse(idOrName).success ? {id: idOrName} : {name: idOrName};
}

/** Returns the query of workspaces with everything `toWorkspace` needs. */
function selectWorkspaces(client: Client | Transaction) {
  return client.orm.public.Workspace.include('project', project =>
    project
      .select('name', 'size')
      .include('repos', repos => repos.select('name').orderBy(repo => repo.position.asc())),
  ).include('branches', branches =>
    branches.select('repo', 'branch').orderBy(branch => branch.repo.asc()),
  );
}

type WorkspaceRow = NonNullable<Awaited<ReturnType<ReturnType<typeof selectWorkspaces>['first']>>>;

/** Returns a workspace as the API shows it, without its tokens. */
function toWorkspace(row: WorkspaceRow): Workspace {
  const {project} = row;
  if (!project) {
    // Postgres does not allow it, which the types of a query with a nested `include` cannot tell
    throw new Error(`Workspace ${row.name} has no project`);
  }
  // Repos the project no longer has come last
  const positions = new Map(project.repos.map(({name}, position) => [name, position]));
  const position = (repo: string) => positions.get(repo) ?? positions.size;

  return {
    id: row.id,
    name: row.name,
    project: project.name,
    size: project.size,
    kind: row.kind,
    state: row.state,
    agentState: row.agentState,
    waitingFor: row.waitingFor,
    prompt: row.prompt,
    failureReason: row.failureReason,
    branches: row.branches.toSorted((a, b) => position(a.repo) - position(b.repo)),
    lastActiveAt: row.lastActiveAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
