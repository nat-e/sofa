import {randomBytes} from 'node:crypto';
import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type AgentState,
  type CreateWorkspaceRequest,
  type Preview,
  type RepoAccess,
  type Workspace,
  type WorkspaceBranch,
  WorkspaceIdSchema,
  type WorkspaceLink,
  WorkspaceLinkIdSchema,
  type WorkspaceLinkInput,
  type WorkspaceMessage,
  WorkspaceMessageIdSchema,
  WorkspaceRefSchema,
  type WorkspaceReport,
  type WorkspaceState,
} from '@sofa/contract';
import {
  ADVISORY_LOCKS,
  type Database,
  lockInTransaction,
  type SqlExecutor,
  sqlExecutor,
  type Transaction,
  UNIQUE_VIOLATION,
} from './database.ts';
import {log} from './log.ts';
import {type StartingPrepare, takePrepareSlot} from './prepare-store.ts';
import type {Contract} from './prisma/contract.d.ts';
import {findPause, WorkspaceRefusalError} from './refusal.ts';
import {toSingleLine} from './single-line.ts';
import {createToken, hashToken, isSameToken} from './token.ts';
import {closeLinksOfTx, closeLinkTx, insertLinksTx, toWorkspaceLink} from './workspace-links.ts';

type Client = PostgresClient<Contract>;

/** The states of workspaces with a pod. Each takes a slot. */
const ACTIVE_STATES = ['starting', 'running', 'sleeping'] as const;

type ActiveState = (typeof ACTIVE_STATES)[number];

/** The states of workspaces whose pod is not stopping. Its token is valid. */
const SERVING_STATES = ['starting', 'running'] as const;

type ServingState = (typeof SERVING_STATES)[number];

/** The states of an agent that does nothing, and does not wait for an answer. */
const IDLE_AGENT_STATES: readonly AgentState[] = ['idle', 'done', 'error'];

/**
 * The changes of version between the start that creates a pod and each state that keeps it. A workspace
 * that a restart puts to sleep while `starting` has one change less: its pod then counts as an orphan,
 * which is deleted all the same.
 */
const VERSIONS_SINCE_START: Record<ActiveState, number> = {starting: 0, running: 1, sleeping: 2};

/** The fields that describe a workspace's agent, access to the API and SSH server without a pod. */
const STOPPED_AGENT = {
  agentState: 'idle',
  waitingFor: null,
  tokenHash: null,
  sshHostPublicKey: null,
} as const;

/** The most characters of a name that is made from a text. */
const MAX_DERIVED_NAME_LENGTH = 24;
/** The most characters of such a name before its random end, which has 9. */
const MAX_RANDOM_NAME_START_LENGTH = 21;

/** The most messages of a workspace to read at once. */
const MAX_RECENT_MESSAGES = 20;

/** The workspaces that a caller can see and change. All others are missing for it. */
export interface WorkspaceScope {
  /** The only project whose workspaces to consider. Without it, those of all projects. */
  projectId?: string;
}

/** A workspace in one of its versions. Every change of state makes a new version. */
export interface WorkspaceVersion {
  id: string;
  version: number;
}

/** The part of a workspace that decides whether it is idle. */
interface WorkspaceActivity {
  state: WorkspaceState;
  agentState: AgentState;
  lastActiveAt: Date;
}

/** A workspace in one of its versions, with what the cluster should have for it. */
export interface WorkspaceSnapshot extends WorkspaceVersion, WorkspaceActivity {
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
  workspace: {state: WorkspaceState; version: number} | undefined,
  startVersion: number | null,
): boolean {
  const state = ACTIVE_STATES.find(active => active === workspace?.state);
  if (!workspace || !state) {
    return false;
  }
  return startVersion === null || startVersion === workspace.version - VERSIONS_SINCE_START[state];
}

/** Returns whether a workspace runs, but has had no work, message or key press since `cutoff`. */
export function isIdle(
  {state, agentState, lastActiveAt}: WorkspaceActivity,
  cutoff: Date,
): boolean {
  return state === 'running' && IDLE_AGENT_STATES.includes(agentState) && lastActiveAt <= cutoff;
}

/** Returns whether a workspace keeps its volume in this state, which is undefined if it is missing. */
export function keepsVolume(state: WorkspaceState | undefined): boolean {
  return state !== undefined && state !== 'archived';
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
    client.orm.public.Workspace.select(
      'id',
      'version',
      'state',
      'agentState',
      'lastActiveAt',
      'updatedAt',
    ).all(),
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

interface ProjectWorkspacesOptions {
  includeArchived: boolean;
  /** The most workspaces to return. */
  limit: number;
}

/**
 * Returns the newest workspaces of a project, newest first, and how many there are without the limit.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listProjectWorkspaces(
  database: Database,
  projectId: string,
  {includeArchived, limit}: ProjectWorkspacesOptions,
): Promise<{workspaces: Workspace[]; total: number}> {
  return database.run(async client => {
    const rows = await selectWorkspaces(client)
      .where({projectId})
      .with(workspaces => !includeArchived && workspaces.where(({state}) => state.neq('archived')))
      .orderBy([workspace => workspace.createdAt.desc(), workspace => workspace.id.desc()])
      .limit(limit)
      .all();
    const {total} = await client.orm.public.Workspace.where({projectId})
      .with(workspaces => !includeArchived && workspaces.where(({state}) => state.neq('archived')))
      .aggregate(aggregate => ({total: aggregate.count()}));
    return {workspaces: rows.map(row => toWorkspace(row)), total};
  });
}

/** A workspace with what was said in it. */
export interface WorkspaceDetail {
  workspace: Workspace;
  /** The start of Pi's last answer that it finished, or null if it reported none. */
  lastOutput: string | null;
  /** The latest messages that were sent to it, oldest first. */
  messages: WorkspaceMessage[];
  /** The number of all messages that were sent to it. */
  messageCount: number;
}

/**
 * Returns the workspace of a project with this ID or name, with its latest messages, or null if the
 * project has none.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findProjectWorkspaceDetail(
  database: Database,
  projectId: string,
  idOrName: string,
): Promise<WorkspaceDetail | null> {
  const key = workspaceKey(idOrName, {projectId});
  if (!key) {
    return null;
  }
  return database.run(async client => {
    const row = await selectWorkspaces(client).where(key).first();
    if (!row) {
      return null;
    }
    const messages = client.orm.public.Message.where({workspaceId: row.id});
    const {messageCount} = await messages.aggregate(aggregate => ({
      messageCount: aggregate.count(),
    }));
    const latest = await messages
      .orderBy([message => message.createdAt.desc(), message => message.id.desc()])
      .limit(MAX_RECENT_MESSAGES)
      .all();
    return {
      workspace: toWorkspace(row),
      lastOutput: row.lastOutput,
      messages: latest.map(message => toMessage(message)).toReversed(),
      messageCount,
    };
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
export interface PreviewedWorkspace extends WorkspaceVersion {
  name: string;
  state: WorkspaceState;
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
  const {id, name, state, version, project} = row;
  return {id, name, state, version, previews: project?.previews ?? []};
}

/** Returns the query of workspaces with the previews of their project, which is never missing. */
function selectPreviews(client: Client) {
  return client.orm.public.Workspace.select(
    'id',
    'name',
    'state',
    'version',
    'previewToken',
  ).include('project', project =>
    project
      .select('id')
      .include('previews', previews =>
        previews.select('name', 'port').orderBy(preview => preview.name.asc()),
      ),
  );
}

/**
 * Creates a workspace of a user like `createWorkspaceTx`. Without a name, makes one from its prompt or
 * its project.
 *
 * @throws {WorkspaceRefusalError} If its name is taken, another open workspace has one of its links, or
 *     its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function createWorkspace(
  database: Database,
  {name, ...content}: CreateWorkspaceRequest,
  userId: string,
): Promise<Workspace | null> {
  const create = (chosenName: string) =>
    database.run(client =>
      client.transaction(tx => createWorkspaceTx(tx, {name: chosenName, ...content}, userId)),
    );
  if (name !== undefined) {
    return create(name);
  }

  const nameSource = content.prompt ?? content.project;
  try {
    return await create(deriveName(nameSource, MAX_DERIVED_NAME_LENGTH));
  } catch (error) {
    if (error instanceof WorkspaceRefusalError && error.code === 'WORKSPACE_ALREADY_EXISTS') {
      return create(randomWorkspaceName(nameSource));
    }
    throw error;
  }
}

/** A workspace to create, whose name is decided. */
interface NewWorkspace extends CreateWorkspaceRequest {
  name: string;
}

/**
 * Stores a new workspace of a user, with a branch in each repo of its project, its links, and its prompt
 * as the first message to Pi. Returns it, or null if there is no such project. The caller must request a
 * schedule after the commit, for the workspace to start when there is a slot for it.
 *
 * @throws {WorkspaceRefusalError} If its name is taken, another open workspace has one of its links, or
 *     its project is paused. The transaction can then only be undone.
 */
export async function createWorkspaceTx(
  tx: Transaction,
  {project: projectName, name, prompt, links = []}: NewWorkspace,
  userId: string,
): Promise<Workspace | null> {
  // Keeps the project from being paused or deleted meanwhile. `forKeyShare` would not wait for an update of
  // `paused`, unless its transaction has locked the project with `forUpdate` first
  const project = await tx.orm.public.Project.where({name: projectName})
    .select('id', 'name', 'paused')
    .forShare()
    .first();
  if (!project) {
    return null;
  }
  const pause = findPause(project);
  if (pause) {
    throw pause;
  }

  const {id: projectId} = project;
  const id = await insertWorkspaceTx(tx, {
    projectId,
    name,
    userId,
    previewToken: randomBytes(16).toString('hex'),
    lastActiveAt: new Date(),
  });
  const repos = await tx.orm.public.Repo.where({projectId})
    .select('name', 'defaultBranch', 'access')
    .all();
  await tx.orm.public.WorkspaceBranch.createAndCount(
    repos.map(repo => ({
      workspaceId: id,
      repo: repo.name,
      branch: repo.access === 'read' ? repo.defaultBranch : `sofa/${name}`,
    })),
  );
  await insertLinksTx(tx, id, links);
  if (prompt !== undefined) {
    await tx.orm.public.Message.createAndCount([{workspaceId: id, text: prompt}]);
  }
  return readWorkspace(tx, id);
}

/** The columns of a new workspace. */
type NewWorkspaceRow = Parameters<Transaction['orm']['public']['Workspace']['create']>[0];

/**
 * Stores the row of a new workspace, and returns its ID.
 *
 * @throws {WorkspaceRefusalError} If its name is taken.
 */
async function insertWorkspaceTx(tx: Transaction, row: NewWorkspaceRow): Promise<string> {
  try {
    return (await tx.orm.public.Workspace.select('id').create(row)).id;
  } catch (error) {
    const isNameTaken =
      SqlQueryError.is(error) &&
      error.sqlState === UNIQUE_VIOLATION &&
      error.constraint === 'Workspace_name_key';
    throw isNameTaken
      ? new WorkspaceRefusalError(
          'WORKSPACE_ALREADY_EXISTS',
          `Workspace ${row.name} already exists. Removed workspaces keep their name`,
          {cause: error},
        )
      : error;
  }
}

/** Returns a name for a workspace that starts like a text and is unlikely to be taken. */
export function randomWorkspaceName(text: string): string {
  const start = deriveName(text, MAX_RANDOM_NAME_START_LENGTH);
  return `${start}-${randomBytes(4).toString('hex')}`;
}

/** Returns the start of a workspace's name, made from the start of a text. */
function deriveName(text: string, maxLength: number): string {
  const name = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, maxLength)
    .replace(/-$/, '');
  return name || 'ws';
}

/**
 * Queues a failed workspace again, and returns it, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it has not failed, or its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function retryWorkspace(
  database: Database,
  idOrName: string,
): Promise<Workspace | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, name, state, version} = locked;
    // Comes before the pause, which does not matter to a workspace that cannot be retried
    if (state !== 'failed') {
      throw new WorkspaceRefusalError('WORKSPACE_NOT_FAILED', `Workspace ${name} has not failed`);
    }
    const pause = await findPauseOf(tx, locked);
    if (pause) {
      throw pause;
    }
    await updateLocked(tx, locked, {
      ...STOPPED_AGENT,
      state: 'queued',
      failureReason: null,
      lastActiveAt: new Date(),
      version: version + 1,
    });
    return readWorkspace(tx, id);
  });
}

/** A workspace that a call may have put to sleep. */
interface SleepResult {
  workspace: Workspace;
  /** Whether this call put it to sleep, so that its pod must stop. */
  hasFallenAsleep: boolean;
}

/**
 * Puts a running workspace to sleep, which revokes its token and host key: its pod can then be
 * deleted. Leaves one that sleeps already as it is. Returns the workspace and whether this call put it
 * to sleep, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it has no pod to stop.
 * @throws {DatabaseUnavailableError}
 */
export async function sleepWorkspace(
  database: Database,
  idOrName: string,
): Promise<SleepResult | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, name, state} = locked;
    if (state !== 'running' && state !== 'sleeping' && state !== 'asleep') {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_SLEEPABLE',
        `Workspace ${name} is ${state}, so it cannot sleep`,
      );
    }
    const hasFallenAsleep = state === 'running';
    if (hasFallenAsleep) {
      await fallAsleep(tx, locked);
    }
    return {workspace: await readWorkspace(tx, id), hasFallenAsleep};
  });
}

/**
 * Puts a workspace to sleep like `sleepWorkspace`, but only if it is still idle since `cutoff`, no
 * message waits for it and the Mac runs no build of it, which the sleep could cancel. Returns whether it
 * did.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function sleepIfIdle(database: Database, id: string, cutoff: Date): Promise<boolean> {
  const hasFallenAsleep = await changeWorkspace(database, id, {}, async (tx, locked) => {
    if (!isIdle(locked, cutoff)) {
      return false;
    }
    const waiting = await tx.orm.public.Message.where({workspaceId: id, deliveredAt: null})
      .select('id')
      .first();
    // Ends by itself, as the Mac limits the time of a build
    const build = await tx.orm.public.Build.where({workspaceId: id, state: 'running'})
      .select('id')
      .first();
    if (waiting || build) {
      return false;
    }
    await fallAsleep(tx, locked);
    return true;
  });
  return hasFallenAsleep ?? false;
}

/**
 * Ends the sleep of a workspace that is still `sleeping` in this version, once its pod is gone. It is
 * then `queued` if something woke it meanwhile and its project is not paused, or else `asleep`. Returns
 * whether it changed, which frees its slot.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function completeSleepingWorkspace(
  database: Database,
  {id, version}: WorkspaceVersion,
): Promise<boolean> {
  const isCompleted = await changeWorkspace(database, id, {}, async (tx, locked) => {
    if (locked.state !== 'sleeping' || locked.version !== version) {
      return false;
    }
    const canWake = locked.wakeRequested && (await findPauseOf(tx, locked)) === null;
    await updateLocked(tx, locked, {
      ...STOPPED_AGENT,
      ...(canWake ? {state: 'queued', lastActiveAt: new Date()} : {state: 'asleep'}),
      wakeRequested: false,
      version: version + 1,
    });
    return true;
  });
  return isCompleted ?? false;
}

/**
 * Queues a workspace that is asleep, or makes one that is still `sleeping` do so once its pod is gone.
 * Leaves one that runs, or is about to, as it is. Returns the workspace, or null if there is none with
 * this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it can no longer run, or must start while its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function wakeWorkspace(
  database: Database,
  idOrName: string,
  scope: WorkspaceScope = {},
): Promise<Workspace | null> {
  return changeWorkspace(database, idOrName, scope, async (tx, locked) => {
    const {id, name, state} = locked;
    if (!canRun(state)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_WAKEABLE',
        `Workspace ${name} is ${state}, so it cannot wake`,
      );
    }
    await wakeLocked(tx, locked);
    return readWorkspace(tx, id);
  });
}

/**
 * Restarts a workspace on its volume, so that its next pod gets the current config. One that starts or
 * runs falls asleep, and is queued once its pod is gone. One that sleeps wakes. A queued one stays as it
 * is, as it gets the config when it starts. Returns the workspace and whether this call put it to sleep,
 * or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it can no longer run, or must stop or start while its project is
 *     paused.
 * @throws {DatabaseUnavailableError}
 */
export async function restartWorkspace(
  database: Database,
  idOrName: string,
): Promise<SleepResult | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, name, state} = locked;
    if (!canRun(state)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_RESTARTABLE',
        `Workspace ${name} is ${state}, so it cannot restart`,
      );
    }
    const hasFallenAsleep = isServing(state);
    // The wake refuses a paused project, which rolls back the sleep
    await wakeLocked(tx, hasFallenAsleep ? await fallAsleep(tx, locked) : locked);
    return {workspace: await readWorkspace(tx, id), hasFallenAsleep};
  });
}

/** The sender of a message, and the workspaces that it can send one to. */
export interface MessageOptions extends WorkspaceScope {
  /** The ID of the workspace that sends it, if one does. It cannot send any to itself. */
  senderWorkspaceId?: string;
}

/**
 * Stores a message to Pi, and wakes its workspace like `createMessageTx`. Returns the message, or null if
 * there is no workspace with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is the sender, can no longer run, or must start while its project
 *     is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function createMessage(
  database: Database,
  idOrName: string,
  text: string,
  {senderWorkspaceId, ...scope}: MessageOptions = {},
): Promise<WorkspaceMessage | null> {
  return changeWorkspace(database, idOrName, scope, (tx, locked) => {
    if (locked.id === senderWorkspaceId) {
      throw new WorkspaceRefusalError(
        'CANNOT_MESSAGE_SELF',
        'A workspace cannot send a message to itself',
      );
    }
    return createMessageTx(tx, locked, text);
  });
}

/**
 * Stores a message to the Pi of a locked workspace, and wakes the workspace if it sleeps. Returns the
 * message. The caller must request a schedule after the commit, for the workspace to start when there is
 * a slot for it.
 *
 * @throws {WorkspaceRefusalError} If the workspace can no longer run, or must start while its project is
 *     paused. Nothing has changed then.
 */
export async function createMessageTx(
  tx: Transaction,
  locked: LockedWorkspace,
  text: string,
): Promise<WorkspaceMessage> {
  const {id, name, state} = locked;
  if (!canRun(state)) {
    throw new WorkspaceRefusalError(
      'WORKSPACE_NOT_MESSAGEABLE',
      `Workspace ${name} is ${state}, so it cannot get messages`,
    );
  }
  await wakeLocked(tx, locked);
  // Otherwise, it could fall asleep before its pod gets the message
  if (!isAsleep(state)) {
    await updateLocked(tx, locked, {lastActiveAt: new Date()});
  }
  return toMessage(await tx.orm.public.Message.create({workspaceId: id, text}));
}

/**
 * Stores a message like `createMessageTx`. Returns whether it did: a workspace can get none once it has
 * failed or was removed, or while it sleeps in a paused project.
 */
export async function tryCreateMessageTx(
  tx: Transaction,
  locked: LockedWorkspace,
  text: string,
): Promise<boolean> {
  try {
    await createMessageTx(tx, locked, text);
    return true;
  } catch (error) {
    if (error instanceof WorkspaceRefusalError) {
      return false;
    }
    throw error;
  }
}

/**
 * Returns the messages that wait for a workspace's Pi, oldest first.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listPendingMessages(
  database: Database,
  workspaceId: string,
): Promise<WorkspaceMessage[]> {
  return database.run(async client => {
    const rows = await client.orm.public.Message.where({workspaceId, deliveredAt: null})
      .orderBy([message => message.createdAt.asc(), message => message.id.asc()])
      .all();
    return rows.map(row => toMessage(row));
  });
}

/**
 * Stores that Pi got a message, which makes the workspace active, and keeps the time of the first
 * delivery if the call is repeated. Changes nothing if the workspace's token was `revoked` since it
 * authenticated, or if the message is `missing`: it does not exist, or belongs to another workspace.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function ackMessage(
  database: Database,
  {id: workspaceId, tokenHash}: AuthenticatedWorkspace,
  messageId: string,
): Promise<'acknowledged' | 'revoked' | 'missing'> {
  // Postgres refuses to compare it
  if (!WorkspaceMessageIdSchema.safeParse(messageId).success) {
    return 'missing';
  }
  return database.run(client =>
    client.transaction(async tx => {
      const workspace = await tx.orm.public.Workspace.where({id: workspaceId, tokenHash})
        .where(({state}) => state.in(SERVING_STATES))
        .select('id')
        .forNoKeyUpdate()
        .first();
      if (!workspace) {
        return 'revoked';
      }
      const count = await tx.orm.public.Message.where({id: messageId, workspaceId}).updateAndCount(
        ({deliveredAt}, {fns}) => ({
          deliveredAt: fns.raw`COALESCE(${deliveredAt}, now())`.returns('pg/timestamptz-date@1'),
        }),
      );
      if (count === 0) {
        return 'missing';
      }
      // Otherwise, it could fall asleep before Pi reports that it works
      await tx.orm.public.Workspace.where({id: workspaceId}).updateAndCount({
        lastActiveAt: new Date(),
      });
      return 'acknowledged';
    }),
  );
}

/** A workspace that no other transaction can change until the end of this one. */
type LockedWorkspace = NonNullable<Awaited<ReturnType<typeof lockFirst>>>;

/**
 * Runs `change` in a transaction that locks a workspace, so that it decides on the current state.
 * Returns its result, or null if the scope has no workspace with this ID or name.
 */
async function changeWorkspace<Result>(
  database: Database,
  idOrName: string,
  scope: WorkspaceScope,
  change: (tx: Transaction, locked: LockedWorkspace) => Promise<Result>,
): Promise<Result | null> {
  const key = workspaceKey(idOrName, scope);
  if (!key) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      const locked = await lockFirst(tx.orm.public.Workspace.where(key));
      return locked && change(tx, locked);
    }),
  );
}

/** Locks the workspace with this ID, a UUID, and returns it, or null if there is none. */
export function lockWorkspaceTx(tx: Transaction, id: string): Promise<LockedWorkspace | null> {
  return lockFirst(tx.orm.public.Workspace.where({id}));
}

type WorkspaceQuery = ReturnType<Transaction['orm']['public']['Workspace']['where']>;

/** Locks the first of these workspaces with `FOR UPDATE`, and returns it, or null if there is none. */
function lockFirst(workspaces: WorkspaceQuery) {
  return workspaces
    .select(
      'id',
      'name',
      'projectId',
      'version',
      'state',
      'agentState',
      'wakeRequested',
      'lastActiveAt',
    )
    .forUpdate()
    .first();
}

type WorkspaceChanges = Parameters<WorkspaceQuery['updateAndCount']>[0];

async function updateLocked(
  tx: Transaction,
  {id}: LockedWorkspace,
  changes: WorkspaceChanges,
): Promise<void> {
  await tx.orm.public.Workspace.where({id}).updateAndCount(changes);
}

/** Makes a `starting` or `running` workspace `sleeping`, and returns it as it is then. */
async function fallAsleep(tx: Transaction, locked: LockedWorkspace): Promise<LockedWorkspace> {
  const changes = {
    ...STOPPED_AGENT,
    state: 'sleeping',
    wakeRequested: false,
    version: locked.version + 1,
  } as const;
  await updateLocked(tx, locked, changes);
  return {...locked, ...changes};
}

/**
 * Wakes a workspace if it is `asleep` or `sleeping`.
 *
 * @throws {WorkspaceRefusalError} If it sleeps and its project is paused.
 */
async function wakeLocked(tx: Transaction, locked: LockedWorkspace): Promise<void> {
  const {state, version, wakeRequested} = locked;
  if (!isAsleep(state)) {
    return;
  }
  const pause = await findPauseOf(tx, locked);
  if (pause) {
    throw pause;
  }

  if (state === 'asleep') {
    await updateLocked(tx, locked, {
      state: 'queued',
      wakeRequested: false,
      lastActiveAt: new Date(),
      version: version + 1,
    });
  } else if (!wakeRequested) {
    // Only once, as each update delays the end of the sleep: the reconciler waits after a change
    await updateLocked(tx, locked, {wakeRequested: true});
  }
}

/** Returns the error that keeps a workspace of a project from starting now, or null. */
async function findPauseOf(tx: Transaction, {projectId}: {projectId: string}) {
  const project = await tx.orm.public.Project.where({id: projectId})
    .select('name', 'paused')
    .first();
  return project && findPause(project);
}

/** Returns whether a workspace in this state starts or runs: only then does its pod's token work. */
export function isServing(state: WorkspaceState): state is ServingState {
  return SERVING_STATES.some(serving => serving === state);
}

/** Returns whether a workspace in this state sleeps, or is about to. */
export function isAsleep(state: WorkspaceState): boolean {
  return state === 'asleep' || state === 'sleeping';
}

/** Returns whether a workspace in this state runs, or will once something wakes it. */
export function canRun(state: WorkspaceState): boolean {
  return state !== 'failed' && state !== 'archived';
}

/** Returns a workspace that exists. */
async function readWorkspace(tx: Transaction, id: string): Promise<Workspace> {
  const row = await selectWorkspaces(tx).where({id}).first();
  if (!row) {
    throw new Error(`Workspace ${id} is missing`);
  }
  return toWorkspace(row);
}

/** A workspace that can fail, in the version and state it was seen in. */
export interface FailableWorkspace extends WorkspaceVersion {
  state: ServingState;
}

/** The failure of a workspace that was `starting` or `running`. */
export interface WorkspaceFailedEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
  failureReason: string;
}

/** A listener that alerts the user to a failure. Called once for each. */
export type OnWorkspaceFailed = (event: WorkspaceFailedEvent) => Promise<void> | void;

/**
 * Marks a workspace as failed, which frees its slot, revokes its token and host key, and tells
 * `onWorkspaceFailed`, whose errors are only logged. Its volume and its links stay, for a retry. Returns
 * false, and does nothing, if the workspace's state or version has changed.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function markWorkspaceFailed(
  database: Database,
  {id, version, state}: FailableWorkspace,
  reason: string,
  onWorkspaceFailed: OnWorkspaceFailed,
): Promise<boolean> {
  const failureReason = toSingleLine(reason);
  const failed = await database.run(client =>
    client.orm.public.Workspace.where({id, version, state})
      .select('name')
      .include('project')
      .updateFirst({
        ...STOPPED_AGENT,
        state: 'failed',
        wakeRequested: false,
        failureReason,
        version: version + 1,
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
      failureReason,
    });
  } catch (error) {
    log.error('Workspace failure not announced', {workspaceId: id, error});
  }
  return true;
}

/**
 * Links a workspace to a thing, whose events then go to it. Returns the link, or null if there is no
 * workspace with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If the workspace was removed, or another open workspace or this one has
 *     such a link.
 * @throws {DatabaseUnavailableError}
 */
export async function linkWorkspace(
  database: Database,
  idOrName: string,
  link: WorkspaceLinkInput,
): Promise<WorkspaceLink | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, {id, name, state}) => {
    if (state === 'archived') {
      throw new WorkspaceRefusalError('WORKSPACE_ARCHIVED', `Workspace ${name} was removed`);
    }
    const [created] = await insertLinksTx(tx, id, [link]);
    return created ?? null;
  });
}

/**
 * Closes a link of a workspace, whose events then no longer go to it, and returns the link. Keeps the
 * time at which it was closed before. Returns null if there is no such workspace, or it has no such
 * link.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function unlinkWorkspace(
  database: Database,
  idOrName: string,
  linkId: string,
): Promise<WorkspaceLink | null> {
  // Postgres refuses to compare it
  if (!WorkspaceLinkIdSchema.safeParse(linkId).success) {
    return null;
  }
  return changeWorkspace(database, idOrName, {}, (tx, {id}) => closeLinkTx(tx, id, linkId));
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

/**
 * Archives a workspace, which revokes its token and host key, and closes its links. Returns the workspace
 * and whether this call archived it, or null if there is none with this ID or name.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function archiveWorkspace(
  database: Database,
  idOrName: string,
): Promise<{workspace: Workspace; isChanged: boolean} | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, state, version} = locked;
    const isChanged = state !== 'archived';
    if (isChanged) {
      await updateLocked(tx, locked, {
        state: 'archived',
        wakeRequested: false,
        tokenHash: null,
        sshHostPublicKey: null,
        version: version + 1,
      });
      await closeLinksOfTx(tx, id);
    }
    return {workspace: await readWorkspace(tx, id), isChanged};
  });
}

/**
 * Gives the free slots to the workspaces that have waited longest, which are then `starting`. A
 * workspace that must wait for its project, or for the login of its user, does not hold up the others.
 * Calls `onStarting` for each, with the transaction that changes it.
 *
 * Then starts a prepare if one is requested and none runs: that of the project whose copy is the
 * oldest. Calls `onPreparing` for it. Without that, no prepare starts.
 *
 * Returns the logins that queued workspaces wait for, each once.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function fillSlots(
  database: Database,
  onStarting: (transaction: SqlExecutor, workspace: WorkspaceVersion) => Promise<void>,
  onPreparing?: (transaction: SqlExecutor, prepare: StartingPrepare) => Promise<void>,
): Promise<AwaitedLogin[]> {
  return database.run(client =>
    client.transaction(async tx => {
      await lockInTransaction(tx, ADVISORY_LOCKS.fillSlots);

      const active = await tx.orm.public.Workspace.where(({state}) => state.in(ACTIVE_STATES))
        .select('projectId')
        .all();
      const activeCounts = new Map<string, number>();
      for (const {projectId} of active) {
        activeCounts.set(projectId, (activeCounts.get(projectId) ?? 0) + 1);
      }

      const queued = await tx.orm.public.Workspace.where({state: 'queued'})
        .select('id', 'version', 'projectId', 'userId', 'state')
        .include('project')
        .include('user', user =>
          user.select('id').include('logins', logins => logins.select('service', 'needsLogin')),
        )
        .orderBy([workspace => workspace.createdAt.asc(), workspace => workspace.id.asc()])
        .all();
      const awaitedLogins = new Map<string, AwaitedLogin>();
      for (const workspace of queued) {
        const {id, version, projectId, userId, project} = workspace;
        const metorialUrl = awaitedMetorialUrl(workspace);
        if (metorialUrl !== null) {
          awaitedLogins.set(`${userId}:${metorialUrl}`, {userId, metorialUrl});
          continue;
        }
        const activeCount = activeCounts.get(projectId) ?? 0;
        if (project.paused || activeCount >= (project.maxWorkspaces ?? Infinity)) {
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
          activeCounts.set(projectId, activeCount + 1);
          await onStarting(sqlExecutor(tx), starting);
        }
      }

      const prepare = onPreparing && (await takePrepareSlot(tx));
      if (prepare) {
        await onPreparing(sqlExecutor(tx), prepare);
      }
      return [...awaitedLogins.values()];
    }),
  );
}

/** A login to a Metorial that queued workspaces wait for. */
interface AwaitedLogin {
  userId: string;
  metorialUrl: string;
}

/** A login that queued workspaces wait for, with what the inbox says about it. */
interface AwaitedLoginDetails extends AwaitedLogin {
  userName: string;
  /** The number of workspaces that wait for it. */
  workspaceCount: number;
  /** The time since which one of them waits. */
  since: Date;
}

/**
 * Returns the logins that users must make for their queued workspaces to start. Leaves out the workspaces
 * of paused projects, which a login would not start.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function listAwaitedLogins(database: Database): Promise<AwaitedLoginDetails[]> {
  const rows = await database.run(async client =>
    client.orm.public.Workspace.where({state: 'queued'})
      .select('userId', 'state', 'lastActiveAt')
      .include('project', project => project.select('metorialUrl', 'paused'))
      .include('user', user =>
        user.select('name').include('logins', logins => logins.select('service', 'needsLogin')),
      )
      .orderBy(workspace => workspace.lastActiveAt.asc())
      .all(),
  );
  const awaited = new Map<string, AwaitedLoginDetails>();
  for (const row of rows) {
    const {userId, lastActiveAt, user} = row;
    const metorialUrl = awaitedMetorialUrl(row);
    // Postgres does not allow a missing user, which the types cannot tell
    if (metorialUrl === null || !user) {
      continue;
    }
    const key = `${userId}:${metorialUrl}`;
    const login = awaited.get(key);
    if (login) {
      login.workspaceCount += 1;
    } else {
      awaited.set(key, {
        userId,
        userName: user.name,
        metorialUrl,
        workspaceCount: 1,
        since: lastActiveAt,
      });
    }
  }
  return [...awaited.values()];
}

/** A workspace that is `starting`, with the copy for its volume. */
interface StartingWorkspace {
  workspace: Workspace;
  /**
   * The prepare whose copy it starts from: the latest of its project, until the workspace has run
   * once. Null if it must keep its files, or if there is no copy.
   */
  preparedRunId: string | null;
}

/**
 * Returns a workspace that is still `starting` in this version, or null if its state has changed
 * since.
 *
 * @throws {DatabaseUnavailableError}
 */
export function findStartingWorkspace(
  database: Database,
  {id, version}: WorkspaceVersion,
): Promise<StartingWorkspace | null> {
  return database.run(async client => {
    const row = await selectWorkspaces(client).where({id, version, state: 'starting'}).first();
    if (!row) {
      return null;
    }
    return {
      workspace: toWorkspace(row),
      preparedRunId: (row.firstStartedAt === null && row.project?.preparedRunId) || null,
    };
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
  const token = createToken();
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
export interface AuthenticatedWorkspace extends FailableWorkspace {
  /** The hash of that token. */
  tokenHash: string;
  workspaceName: string;
  /** The ID of its user. */
  userId: string;
  userName: string;
  projectId: string;
  projectName: string;
  /** The URL of its project's Metorial, if there is one. */
  metorialUrl: string | null;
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
      .select('id', 'name', 'version', 'state', 'tokenHash', 'userId')
      .include('user', user => user.select('name'))
      .include('project', project =>
        project
          .select('id', 'name', 'metorialUrl')
          .include('repos', repos =>
            repos.select('url', 'access').orderBy(repo => repo.position.asc()),
          ),
      )
      .first(),
  );
  // Postgres does not allow a missing project or user, which the types cannot tell
  if (!row?.project || !row.user || !isSameToken(row.tokenHash, hash)) {
    return null;
  }
  const {id, name: workspaceName, version, state, userId, project} = row;
  if (!isServing(state)) {
    return null;
  }
  const {id: projectId, name: projectName, metorialUrl, repos} = project;
  return {
    id,
    version,
    state,
    tokenHash: hash,
    workspaceName,
    userId,
    userName: row.user.name,
    projectId,
    projectName,
    metorialUrl,
    repos,
  };
}

/** The part of a workspace and its project that its pod sets itself up from. */
interface WorkspaceSetup {
  branches: WorkspaceBranch[];
  previewToken: string;
  /** The repos of its project now, which can differ from those with a branch. */
  repos: Array<{name: string; url: string; defaultBranch: string}>;
  setupCommand: string | null;
  devCommand: string | null;
  instructions: string | null;
  previews: Preview[];
}

/**
 * Returns what the pod of the workspace with this ID sets itself up from, or null if it is gone.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function findWorkspaceSetup(
  database: Database,
  id: string,
): Promise<WorkspaceSetup | null> {
  const row = await database.run(client =>
    client.orm.public.Workspace.where({id})
      .select('previewToken')
      .include('branches', branches => branches.select('repo', 'branch'))
      .include('project', project =>
        project
          .select('setupCommand', 'devCommand', 'instructions')
          .include('repos', repos =>
            repos.select('name', 'url', 'defaultBranch').orderBy(repo => repo.position.asc()),
          )
          .include('previews', previews =>
            previews.select('name', 'port').orderBy(preview => preview.name.asc()),
          ),
      )
      .first(),
  );
  // Postgres does not allow a missing project, which the types cannot tell
  if (!row?.project) {
    return null;
  }
  const {branches, previewToken, project} = row;
  const {repos, setupCommand, devCommand, instructions, previews} = project;
  return {branches, previewToken, repos, setupCommand, devCommand, instructions, previews};
}

/** The start of a wait for the user, in a workspace that runs. */
export interface WorkspaceWaitingEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
}

/** A listener that alerts the user to a wait. Called once for each, however many questions it has. */
export type OnWorkspaceWaiting = (event: WorkspaceWaitingEvent) => Promise<void> | void;

/**
 * Stores what a workspace's pod reports. A `starting` workspace that is ready is then `running`, and
 * active. Keeps the last output of an earlier report if this one has none. Tells `onWorkspaceWaiting` if
 * the workspace runs and has just begun to wait for the user. An error of `onWorkspaceWaiting` is only
 * logged. Returns false if its token was revoked since it authenticated.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function recordReport(
  database: Database,
  {id, tokenHash, projectName}: AuthenticatedWorkspace,
  {
    ready = false,
    agentState,
    waitingFor = null,
    activity = false,
    lastOutput,
    sshHostPublicKey,
  }: WorkspaceReport,
  onWorkspaceWaiting: OnWorkspaceWaiting,
): Promise<boolean> {
  const recorded = await database.run(client =>
    client.transaction(async tx => {
      const workspaces = tx.orm.public.Workspace.where({id, tokenHash});
      // The lock makes concurrent reports see each other's change, so only one begins a wait
      const previous = await workspaces
        .where(({state}) => state.in(SERVING_STATES))
        .select('name', 'version', 'state', 'agentState', 'firstStartedAt')
        .forNoKeyUpdate()
        .first();
      if (!previous) {
        return null;
      }

      const wasRunning = previous.state === 'running';
      const isStarted = ready && !wasRunning;
      const isActive = activity || isStarted || agentState !== previous.agentState;
      await workspaces.updateAndCount({
        agentState,
        waitingFor: agentState === 'waiting' ? waitingFor : null,
        ...(isActive ? {lastActiveAt: new Date()} : {}),
        ...(lastOutput === undefined ? {} : {lastOutput}),
        ...(sshHostPublicKey === undefined ? {} : {sshHostPublicKey}),
        ...(isStarted
          ? {
              state: 'running',
              version: previous.version + 1,
              // From now on, it never starts from its project's prepared copy again
              firstStartedAt: previous.firstStartedAt ?? new Date(),
            }
          : {}),
      });

      const wasWaiting = wasRunning && previous.agentState === 'waiting';
      const isWaiting = (wasRunning || isStarted) && agentState === 'waiting';
      return {name: previous.name, hasBegunToWait: isWaiting && !wasWaiting};
    }),
  );
  if (!recorded) {
    return false;
  }

  if (recorded.hasBegunToWait) {
    try {
      await onWorkspaceWaiting({workspaceId: id, workspaceName: recorded.name, projectName});
    } catch (error) {
      log.error('Workspace wait not announced', {workspaceId: id, error});
    }
  }
  return true;
}

type WorkspaceKey = ({id: string} | {name: string}) & WorkspaceScope;

/** Returns the filter that finds a workspace by its ID or name, or null if it can be neither. */
function workspaceKey(idOrName: string, {projectId}: WorkspaceScope = {}): WorkspaceKey | null {
  // No workspace has an invalid name, and Postgres refuses some, such as those with NUL
  if (!WorkspaceRefSchema.safeParse(idOrName).success) {
    return null;
  }
  return {
    ...(WorkspaceIdSchema.safeParse(idOrName).success ? {id: idOrName} : {name: idOrName}),
    ...(projectId === undefined ? {} : {projectId}),
  };
}

/** The part of a workspace that decides whether it waits for a login. */
interface LoginNeed {
  state: WorkspaceState;
  /** Never null, as Postgres does not allow it, which the types cannot tell. So is the user. */
  project: {metorialUrl: string | null; paused: boolean} | null;
  /** The user, with their logins to services, also those that ended. */
  user: {logins: Array<{service: string; needsLogin: boolean}>} | null;
}

/**
 * Returns the URL of the Metorial that the user of a queued workspace must sign in to before it starts, or
 * null if it waits for no login. One of a paused project waits for the end of the pause first.
 */
function awaitedMetorialUrl({state, project, user}: LoginNeed): string | null {
  if (state !== 'queued' || !project || project.paused) {
    return null;
  }
  const {metorialUrl} = project;
  const hasLogin = user?.logins.some(
    ({service, needsLogin}) => service === metorialUrl && !needsLogin,
  );
  return hasLogin ? null : metorialUrl;
}

/** Returns the query of workspaces with everything `toWorkspace` needs. */
function selectWorkspaces(client: Client | Transaction) {
  return client.orm.public.Workspace.include('project', project =>
    project
      .select('name', 'preparedRunId', 'metorialUrl', 'paused')
      .include('repos', repos => repos.select('name').orderBy(repo => repo.position.asc())),
  )
    .include('user', user =>
      user
        .select('tailscaleLogin', 'name')
        .include('logins', logins => logins.select('service', 'needsLogin')),
    )
    .include('branches', branches =>
      branches.select('repo', 'branch').orderBy(branch => branch.repo.asc()),
    )
    .include('links', links =>
      links
        .where(({closedAt}) => closedAt.isNull())
        .orderBy([link => link.createdAt.asc(), link => link.id.asc()]),
    );
}

type WorkspaceRow = NonNullable<Awaited<ReturnType<ReturnType<typeof selectWorkspaces>['first']>>>;

/** Returns a workspace as the API shows it, without its tokens. */
function toWorkspace(row: WorkspaceRow): Workspace {
  const {project, user} = row;
  if (!project || !user) {
    // Postgres does not allow it, which the types of a query with a nested `include` cannot tell
    throw new Error(`Workspace ${row.name} has no project or user`);
  }
  // Repos the project no longer has come last
  const positions = new Map(project.repos.map(({name}, position) => [name, position]));
  const position = (repo: string) => positions.get(repo) ?? positions.size;

  return {
    id: row.id,
    name: row.name,
    project: project.name,
    user: {login: user.tailscaleLogin, name: user.name},
    state: row.state,
    waitsForLogin: awaitedMetorialUrl(row) !== null,
    agentState: row.agentState,
    waitingFor: row.waitingFor,
    failureReason: row.failureReason,
    branches: row.branches.toSorted((a, b) => position(a.repo) - position(b.repo)),
    links: row.links.map(link => toWorkspaceLink(link)),
    lastActiveAt: row.lastActiveAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Returns a message as the API shows it. */
function toMessage({
  id,
  workspaceId,
  text,
  deliveredAt,
  createdAt,
}: {
  id: string;
  workspaceId: string;
  text: string;
  deliveredAt: Date | null;
  createdAt: Date;
}): WorkspaceMessage {
  return {
    id,
    workspaceId,
    text,
    deliveredAt: deliveredAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
  };
}
