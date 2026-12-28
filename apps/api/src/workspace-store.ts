import {randomBytes} from 'node:crypto';
import {SqlQueryError} from '@prisma/orm-family-sql/errors';
import type {PostgresClient} from '@prisma/orm-postgres/runtime';
import {
  type AgentState,
  type AutonomousKind,
  type CreateWorkspaceRequest,
  isAutonomousKind,
  MAX_AUTO_WAKES_IN_A_ROW,
  type Preview,
  type Project,
  ProjectNameSchema,
  type RepoAccess,
  type Workspace,
  WorkspaceIdSchema,
  type WorkspaceKind,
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
  FOREIGN_KEY_VIOLATION,
  lockInTransaction,
  type SqlExecutor,
  sqlExecutor,
  type Transaction,
  UNIQUE_VIOLATION,
  withSavepoint,
} from './database.ts';
import {recordCooldownsTx} from './event-cooldown-store.ts';
import {log} from './log.ts';
import {type StartingPrepare, takePrepareSlot} from './prepare-store.ts';
import type {Contract} from './prisma/contract.d.ts';
import {findProject} from './project-store.ts';
import {describeAutonomousKind, findPause, WorkspaceRefusalError} from './refusal.ts';
import {toSingleLine} from './single-line.ts';
import {createToken, hashToken, isSameToken} from './token.ts';
import {
  type LockedTrigger,
  lockTriggerOfWorkspaceTx,
  type OnTriggerPaused,
  recordTriggerFailureTx,
  resetTriggerFailuresTx,
  type TriggerPausedEvent,
} from './trigger-failures.ts';
import {
  closeLinksOfTx,
  closeLinkTx,
  insertLinksTx,
  moveLinksTx,
  toWorkspaceLink,
} from './workspace-links.ts';

type Client = PostgresClient<Contract>;

/** The states of workspaces with a pod. Each takes a slot. */
const ACTIVE_STATES = ['starting', 'running', 'sleeping'] as const;

type ActiveState = (typeof ACTIVE_STATES)[number];

/** The states of workspaces whose pod is not stopping. Its token is valid. */
const SERVING_STATES = ['starting', 'running'] as const;

type ServingState = (typeof SERVING_STATES)[number];

/** The states of an agent that has nothing left to do, and does not need the user. */
const IDLE_AGENT_STATES: readonly AgentState[] = ['idle', 'done'];

/** The changes of version between the start that creates a pod and each state that keeps it. */
const VERSIONS_SINCE_START: Record<ActiveState, number> = {starting: 0, running: 1, sleeping: 2};

/** The fields that describe a workspace's agent, access to the API and SSH server without a pod. */
const STOPPED_AGENT = {
  agentState: 'idle',
  waitingFor: null,
  tokenHash: null,
  sshHostPublicKey: null,
} as const;

/** The fields of a workspace that events have not woken since the user last used it. */
const NO_AUTO_WAKES = {autoWakesInARow: 0, autoWakeLimitedAt: null} as const;

/** The most characters of a name before its suffix, which is 5 characters long, or 9 for a job. */
const MAX_DERIVED_NAME_LENGTH = 24;
const MAX_JOB_NAME_LENGTH = 21;
/** The most characters of an event's name in that of its triage, which also has `triage-` and a suffix. */
const MAX_TRIAGE_SEED_LENGTH = 14;
/** The most characters of a project's name in that of its desk, which also has `-desk`. */
const MAX_DESK_PROJECT_LENGTH = 25;
const MAX_NAME_ATTEMPTS = 10;

/** The most workspaces that one run of each kind can propose. */
const MAX_PROPOSALS: Record<AutonomousKind, number> = {triage: 1, job: 3};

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
  kind: WorkspaceKind;
  state: WorkspaceState;
  agentState: AgentState;
  lastActiveAt: Date;
}

/** A workspace in one of its versions, with what the cluster should have for it. */
export interface WorkspaceSnapshot extends WorkspaceVersion, WorkspaceActivity {
  /** The time at which it failed or was removed, or null. */
  endedAt: Date | null;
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

/**
 * Returns whether a workspace runs, but has had no work or key press since `cutoff`. A job or a triage
 * never is idle, as it ends by itself.
 */
export function isIdle(
  {kind, state, agentState, lastActiveAt}: WorkspaceActivity,
  cutoff: Date,
): boolean {
  return (
    !isAutonomousKind(kind) &&
    state === 'running' &&
    IDLE_AGENT_STATES.includes(agentState) &&
    lastActiveAt <= cutoff
  );
}

/** Returns whether a workspace keeps its volume in this state, which is undefined if it is missing. */
export function keepsVolume(state: WorkspaceState | undefined): boolean {
  return state !== undefined && state !== 'archived' && state !== 'proposed';
}

/** The workspaces to list. */
interface WorkspaceFilter {
  /** Whether to list the archived ones too. Does not matter with a `state`. */
  includeArchived: boolean;
  /** The only state to list. */
  state?: WorkspaceState;
  /** The name of the only project to list, which may not exist. */
  project?: string;
}

/**
 * Returns the workspaces that a filter matches, newest first.
 *
 * @throws {DatabaseUnavailableError}
 */
export function listWorkspaces(
  database: Database,
  {includeArchived, state: onlyState, project: projectName}: WorkspaceFilter,
): Promise<Workspace[]> {
  return database.run(async client => {
    const project =
      projectName === undefined
        ? undefined
        : await client.orm.public.Project.where({name: projectName}).select('id').first();
    if (project === null) {
      return [];
    }
    const rows = await selectWorkspaces(client)
      .where({
        ...(onlyState === undefined ? {} : {state: onlyState}),
        ...(project === undefined ? {} : {projectId: project.id}),
      })
      .with(
        workspaces =>
          onlyState === undefined &&
          !includeArchived &&
          workspaces.where(({state}) => state.neq('archived')),
      )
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
      'kind',
      'state',
      'agentState',
      'lastActiveAt',
      'endedAt',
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
  kind: WorkspaceKind;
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
      .select('id', 'name', 'kind', 'state', 'sshHostPublicKey')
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
    const {id, name, state, previewToken} = row;
    return {id, name, state, previewToken, previews: previewsOf(row)};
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
  const {id, name, state, version} = row;
  return {id, name, state, version, previews: previewsOf(row)};
}

/** Returns the previews of a workspace. A desk and a triage have none, as they do not run the project. */
function previewsOf({
  kind,
  project,
}: {
  kind: WorkspaceKind;
  project: {previews: Preview[]} | null;
}): Preview[] {
  return kind === 'desk' || kind === 'triage' ? [] : (project?.previews ?? []);
}

/** Returns the query of workspaces with what `previewsOf` needs. */
function selectPreviews(client: Client) {
  return client.orm.public.Workspace.select(
    'id',
    'name',
    'kind',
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

/** The one who creates a workspace, and the limits if that is not the user. */
export interface CreateWorkspaceOptions extends WorkspaceScope {
  /** The ID of the user that it is for. Without it, or with null, it is for nobody. */
  userId?: string | null;
  /** The number of open tasks at which its project gets no other one. Without it, there is no limit. */
  maxOpenTasks?: number;
}

/**
 * Stores a new workspace, which waits for a slot, and returns it. Returns null if its project does
 * not exist, or is not the one of the scope.
 *
 * @throws {WorkspaceRefusalError} If its name is taken, another open workspace has one of its links, or
 *     its project is paused or has too many open tasks.
 * @throws {DatabaseUnavailableError}
 */
export async function createWorkspace(
  database: Database,
  {project: projectName, name, ...content}: CreateWorkspaceRequest,
  options: CreateWorkspaceOptions = {},
): Promise<Workspace | null> {
  const project = await findProject(database, projectName);
  if (!project || (options.projectId !== undefined && project.id !== options.projectId)) {
    return null;
  }
  const pause = findPause(project);
  if (pause) {
    throw pause;
  }

  if (name !== undefined) {
    return insertTask(database, project, {name, ...content}, options);
  }
  return insertUnderFreeName(
    attempt => deriveTaskName(content.prompt ?? projectName, attempt),
    freeName => insertTask(database, project, {name: freeName, ...content}, options),
  );
}

/**
 * Returns the open desk of the project with this name, and whether this call created it for the user with
 * the ID `userId`, or null if there is no such project. Wakes a desk that sleeps, and leaves any other as
 * it is, even one that failed.
 *
 * @throws {WorkspaceRefusalError} If a desk must start while the project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function openDesk(
  database: Database,
  projectName: string,
  userId: string | null,
): Promise<{workspace: Workspace; isCreated: boolean} | null> {
  // No project has an invalid name, and Postgres refuses some, such as those with NUL
  if (!ProjectNameSchema.safeParse(projectName).success) {
    return null;
  }
  const open = () =>
    insertUnderFreeName(
      attempt => deriveDeskName(projectName, attempt),
      name =>
        database.run(client => client.transaction(tx => openDeskTx(tx, projectName, name, userId))),
    );
  try {
    return await open();
  } catch (error) {
    if (!isDeskConflict(error)) {
      throw error;
    }
    // The project has just got another desk, which this now finds
    return open();
  }
}

/** Does the work of `openDesk`, with the name for a new desk. */
async function openDeskTx(
  tx: Transaction,
  projectName: string,
  name: string,
  userId: string | null,
): Promise<{workspace: Workspace; isCreated: boolean} | null> {
  // Another call waits here, and then finds the desk that this one creates
  const project = await tx.orm.public.Project.where({name: projectName})
    .select('id', 'name', 'paused')
    .forNoKeyUpdate()
    .first();
  if (!project) {
    return null;
  }

  const desk = await lockFirst(
    tx.orm.public.Workspace.where({projectId: project.id, kind: 'desk'}).where(({state}) =>
      state.neq('archived'),
    ),
  );
  if (desk) {
    if (isAsleep(desk.state)) {
      await wakeLocked(tx, desk, 'user');
    }
    return {workspace: await readWorkspace(tx, desk.id), isCreated: false};
  }

  const pause = findPause(project);
  if (pause) {
    throw pause;
  }
  const repos = await readBranchedRepos(tx, project.id);
  const workspace = await insertWorkspaceTx(
    tx,
    {id: project.id, repos},
    {name, prompt: null, kind: 'desk', userId},
  );
  return {workspace, isCreated: true};
}

/** The job of a schedule to create a workspace for. */
interface NewJob {
  projectId: string;
  scheduleId: string;
  scheduleName: string;
  prompt: string;
}

/**
 * Stores the workspace of a new job, which waits for a slot, and returns it. Its name starts like that
 * of its schedule.
 */
export async function createJobWorkspaceTx(
  tx: Transaction,
  {projectId, scheduleId, scheduleName, prompt}: NewJob,
): Promise<Workspace> {
  const repos = await readBranchedRepos(tx, projectId);
  return insertUnderFreeName(
    () => deriveJobName(scheduleName),
    // The error of a name that is taken would otherwise end the transaction
    name =>
      withSavepoint(tx, () =>
        insertWorkspaceTx(tx, {id: projectId, repos}, {name, prompt, kind: 'job', scheduleId}),
      ),
  );
}

/** The triage of an event to create a workspace for. */
interface NewTriage {
  projectId: string;
  eventRuleId: string;
  /** The text to make its name from. */
  nameSeed: string;
  prompt: string;
  /** The things that the event is about. */
  links: readonly WorkspaceLinkInput[];
}

/**
 * Stores the workspace of a new triage, which waits for a slot, and returns it. Returns null, and leaves
 * the transaction as it was, if an open workspace is about one of the same things.
 */
export async function createTriageWorkspaceTx(
  tx: Transaction,
  {projectId, eventRuleId, nameSeed, prompt, links}: NewTriage,
): Promise<Workspace | null> {
  // Before the rule and the workspace, like in all transactions
  await lockProjectTx(tx, projectId);
  const repos = await readBranchedRepos(tx, projectId);
  try {
    return await insertUnderFreeName(
      () => deriveTriageName(nameSeed),
      name =>
        // Undoes both the workspace and its links
        withSavepoint(tx, () =>
          insertWorkspaceTx(
            tx,
            {id: projectId, repos},
            {name, prompt, kind: 'triage', eventRuleId, links},
          ),
        ),
    );
  } catch (error) {
    if (error instanceof WorkspaceRefusalError && error.code === 'WORKSPACE_LINK_ALREADY_OPEN') {
      return null;
    }
    throw error;
  }
}

/** The workspace that proposes another one. */
export interface ProposingWorkspace {
  workspaceId: string;
  projectId: string;
  kind: AutonomousKind;
}

/** The task that a workspace proposes. */
export interface NewProposal {
  /** One line that says what it is for. */
  title: string;
  prompt: string;
  /** The name of the workspace, made from the title when missing. */
  name?: string;
}

/**
 * Stores a task that only starts once the user approves it, in the project of the workspace that proposes
 * it, and returns it. It takes over the links of a triage. Also works while the project is paused.
 *
 * @throws {WorkspaceRefusalError} If the workspace that proposes it has ended or has proposed enough, or
 *     the name is taken.
 * @throws {DatabaseUnavailableError}
 */
export async function proposeWorkspace(
  database: Database,
  {workspaceId, projectId, kind}: ProposingWorkspace,
  {title, prompt, name}: NewProposal,
): Promise<Workspace> {
  return database.run(client =>
    client.transaction(async tx => {
      await lockProjectTx(tx, projectId);
      // Concurrent calls wait here, and then count each other's proposal
      const proposer = await tx.orm.public.Workspace.where({id: workspaceId, projectId, kind})
        .where(({state}) => state.in(SERVING_STATES))
        .select('id')
        .forUpdate()
        .first();
      if (!proposer) {
        throw new WorkspaceRefusalError(
          'WORKSPACE_NOT_RUNNING',
          'The workspace that proposes this has ended',
        );
      }
      await checkProposalsTx(tx, workspaceId, kind);

      const insert = (freeName: string) =>
        withSavepoint(tx, () =>
          insertWorkspaceTx(
            tx,
            // Its branches come with the approval, for the repos that the project has then
            {id: projectId, repos: []},
            {
              name: freeName,
              prompt,
              kind: 'task',
              proposal: {summary: title, proposedByWorkspaceId: workspaceId},
            },
          ),
        );
      const proposed =
        name === undefined
          ? await insertUnderFreeName(attempt => deriveTaskName(title, attempt), insert)
          : await insert(name);
      if (kind === 'triage') {
        await moveLinksTx(tx, workspaceId, proposed.id);
      }
      return readWorkspace(tx, proposed.id);
    }),
  );
}

/**
 * Refuses another proposal of a workspace that has made all it can. The caller must have locked the
 * workspace.
 *
 * @throws {WorkspaceRefusalError}
 */
async function checkProposalsTx(
  tx: Transaction,
  proposedByWorkspaceId: string,
  kind: AutonomousKind,
): Promise<void> {
  const proposals = await tx.orm.public.Workspace.where({proposedByWorkspaceId})
    .select('name')
    .orderBy([workspace => workspace.createdAt.asc(), workspace => workspace.id.asc()])
    .all();
  if (proposals.length < MAX_PROPOSALS[kind]) {
    return;
  }
  const names = proposals.map(({name}) => name).join(', ');
  throw new WorkspaceRefusalError(
    'PROPOSAL_LIMIT_REACHED',
    kind === 'triage'
      ? `This triage already proposed workspace ${names}; only one proposal per triage run is allowed`
      : `This job already proposed workspaces ${names}; only ${MAX_PROPOSALS[kind]} proposals per job run are allowed`,
  );
}

/**
 * Queues a proposed workspace for the user who approves it, if any, with a branch in each repo that its
 * project has now, and returns it.
 * Returns null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is not proposed, or its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function approveWorkspace(
  database: Database,
  idOrName: string,
  userId: string | null,
): Promise<Workspace | null> {
  return changeProposal(database, idOrName, async (tx, locked) => {
    const {id, projectId, version} = locked;
    const pause = await findPauseOf(tx, locked);
    if (pause) {
      throw pause;
    }
    await updateLocked(tx, locked, {
      state: 'queued',
      userId,
      lastActiveAt: new Date(),
      version: version + 1,
    });
    await insertBranchesTx(tx, locked, await readBranchedRepos(tx, projectId));
    return readWorkspace(tx, id);
  });
}

/**
 * Archives a proposed workspace, and returns it. The events about the same things then start no triage in
 * its project for 7 days. Returns null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is not proposed.
 * @throws {DatabaseUnavailableError}
 */
export async function dismissWorkspace(
  database: Database,
  idOrName: string,
): Promise<Workspace | null> {
  return changeProposal(database, idOrName, async (tx, locked) => {
    const {id, projectId, version} = locked;
    const now = new Date();
    await updateLocked(tx, locked, {state: 'archived', endedAt: now, version: version + 1});
    const links = await closeLinksOfTx(tx, id);
    await recordCooldownsTx(tx, projectId, links, now);
    return readWorkspace(tx, id);
  });
}

/**
 * Runs `change` in a transaction that locks a proposed workspace, after its project. Returns its result,
 * or null if there is no workspace with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If the workspace is not proposed.
 */
async function changeProposal(
  database: Database,
  idOrName: string,
  change: (tx: Transaction, locked: LockedWorkspace) => Promise<Workspace>,
): Promise<Workspace | null> {
  const key = workspaceKey(idOrName);
  if (!key) {
    return null;
  }
  return database.run(client =>
    client.transaction(async tx => {
      await lockProjectOfWorkspaceTx(tx, key);
      const locked = await lockFirst(tx.orm.public.Workspace.where(key));
      if (!locked) {
        return null;
      }
      if (locked.state !== 'proposed') {
        throw new WorkspaceRefusalError(
          'WORKSPACE_NOT_PROPOSED',
          `Workspace ${locked.name} is ${locked.state}, not proposed`,
        );
      }
      return change(tx, locked);
    }),
  );
}

/**
 * Keeps a project from being deleted until the end of the transaction. Must come before all other locks,
 * see `lockTriggerOfWorkspaceTx`: storing a row that refers to the project takes the same lock.
 */
export async function lockProjectTx(tx: Transaction, id: string): Promise<void> {
  await tx.orm.public.Project.where({id}).select('id').forKeyShare().first();
}

/** Locks the project of a workspace like `lockProjectTx`, if there is such a workspace. */
async function lockProjectOfWorkspaceTx(tx: Transaction, key: WorkspaceKey): Promise<void> {
  const workspace = await tx.orm.public.Workspace.where(key).select('projectId').first();
  if (workspace) {
    await lockProjectTx(tx, workspace.projectId);
  }
}

/**
 * Calls `insert` with the name that `nameAttempt` returns for the first attempt, and again for the
 * next ones while another workspace has the name. Returns the result of `insert`.
 *
 * @throws {WorkspaceRefusalError} If the names of all attempts are taken.
 */
async function insertUnderFreeName<Result>(
  nameAttempt: (attempt: number) => string,
  insert: (name: string) => Promise<Result>,
): Promise<Result> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await insert(nameAttempt(attempt));
    } catch (error) {
      const isNameTaken =
        error instanceof WorkspaceRefusalError && error.code === 'WORKSPACE_ALREADY_EXISTS';
      if (!isNameTaken || attempt === MAX_NAME_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/** Returns whether a query failed because the project already has an open desk. */
function isDeskConflict(error: unknown): boolean {
  return (
    SqlQueryError.is(error) &&
    error.sqlState === UNIQUE_VIOLATION &&
    // Prisma adds a hash to the name of the index
    error.constraint?.startsWith('Workspace_one_open_desk_per_project_') === true
  );
}

/** Returns a name for the desk of a project. Only the first attempt has no random suffix. */
function deriveDeskName(projectName: string, attempt: number): string {
  if (attempt === 1) {
    return `${deriveName(projectName, MAX_DESK_PROJECT_LENGTH)}-desk`;
  }
  const suffix = `-${randomBytes(2).toString('hex')}`;
  return `${deriveName(projectName, MAX_DESK_PROJECT_LENGTH - suffix.length)}-desk${suffix}`;
}

/** Returns a name for a task, made from a text. Only the first attempt has no random suffix. */
function deriveTaskName(text: string, attempt: number): string {
  const name = deriveName(text, MAX_DERIVED_NAME_LENGTH);
  return attempt === 1 ? name : `${name}-${randomBytes(2).toString('hex')}`;
}

/** Returns a name for the triage of an event, unlikely to be taken. */
function deriveTriageName(seed: string): string {
  return `triage-${deriveName(seed, MAX_TRIAGE_SEED_LENGTH)}-${randomBytes(4).toString('hex')}`;
}

/** Returns a name for the workspace of a schedule's job, unlikely to be taken. */
function deriveJobName(scheduleName: string): string {
  return `${deriveName(scheduleName, MAX_JOB_NAME_LENGTH)}-${randomBytes(4).toString('hex')}`;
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

/** The fields of a new task. */
interface NewTask {
  name: string;
  prompt?: string;
  links?: WorkspaceLinkInput[];
}

/** Stores a new task and returns it, or null if its project was deleted or renamed meanwhile. */
async function insertTask(
  database: Database,
  project: Project,
  {name, prompt, links}: NewTask,
  {projectId, maxOpenTasks, userId}: CreateWorkspaceOptions,
): Promise<Workspace | null> {
  try {
    return await database.run(client =>
      client.transaction(async tx => {
        if (projectId !== undefined || maxOpenTasks !== undefined) {
          // Concurrent calls wait here, and then count each other's task
          const locked = await tx.orm.public.Project.where({id: project.id, name: project.name})
            .select('id')
            .forNoKeyUpdate()
            .first();
          if (!locked) {
            return null;
          }
        }
        if (maxOpenTasks !== undefined) {
          await checkOpenTasksTx(tx, project, maxOpenTasks);
        }
        return insertWorkspaceTx(tx, project, {
          name,
          prompt: prompt ?? null,
          kind: 'task',
          userId,
          links,
        });
      }),
    );
  } catch (error) {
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
 * Refuses another task in a project that has `maxOpenTasks` or more. The caller must have locked the
 * project, or concurrent calls would not count each other's task.
 *
 * @throws {WorkspaceRefusalError}
 */
async function checkOpenTasksTx(
  tx: Transaction,
  {id: projectId, name}: Project,
  maxOpenTasks: number,
): Promise<void> {
  const {count} = await tx.orm.public.Workspace.where({projectId, kind: 'task'})
    .where(({state}) => state.neq('archived'))
    .aggregate(aggregate => ({count: aggregate.count()}));
  if (count >= maxOpenTasks) {
    throw new WorkspaceRefusalError(
      'DESK_TASK_LIMIT_REACHED',
      `Project ${name} has ${count} open tasks. The user must remove some before another can start`,
    );
  }
}

/** A repo in which a new workspace gets a branch. */
interface BranchedRepo {
  name: string;
  defaultBranch: string;
  access: RepoAccess;
}

/** Returns the repos of a project. */
async function readBranchedRepos(tx: Transaction, projectId: string): Promise<BranchedRepo[]> {
  return tx.orm.public.Repo.where({projectId}).select('name', 'defaultBranch', 'access').all();
}

interface NewWorkspace {
  name: string;
  prompt: string | null;
  kind: WorkspaceKind;
  /** The ID of the user that starts it, if there is one. */
  userId?: string | null;
  /** The schedule that starts it, if there is one. */
  scheduleId?: string;
  /** The event rule that starts it, if there is one. */
  eventRuleId?: string;
  /** The part of a proposal that other workspaces lack. Without it, the workspace is queued. */
  proposal?: {summary: string; proposedByWorkspaceId: string};
  /** The things that it is about. None by default. */
  links?: readonly WorkspaceLinkInput[];
}

/**
 * Stores a new workspace, with a branch in each of these repos, and returns it.
 *
 * @throws {WorkspaceRefusalError} If its name is taken, or another open workspace has one of its links.
 */
async function insertWorkspaceTx(
  tx: Transaction,
  {id: projectId, repos}: {id: string; repos: BranchedRepo[]},
  {name, prompt, kind, userId, scheduleId, eventRuleId, proposal, links = []}: NewWorkspace,
): Promise<Workspace> {
  let id: string;
  try {
    ({id} = await tx.orm.public.Workspace.select('id').create({
      projectId,
      name,
      kind,
      state: proposal ? 'proposed' : 'queued',
      prompt,
      userId,
      scheduleId,
      eventRuleId,
      proposalSummary: proposal?.summary,
      proposedByWorkspaceId: proposal?.proposedByWorkspaceId,
      previewToken: randomBytes(16).toString('hex'),
      lastActiveAt: new Date(),
    }));
  } catch (error) {
    if (
      SqlQueryError.is(error) &&
      error.sqlState === UNIQUE_VIOLATION &&
      error.constraint === 'Workspace_name_key'
    ) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_ALREADY_EXISTS',
        `Workspace ${name} already exists. Removed workspaces keep their name`,
        {cause: error},
      );
    }
    throw error;
  }
  await insertBranchesTx(tx, {id, name, kind}, repos);
  await insertLinksTx(tx, id, links);
  return readWorkspace(tx, id);
}

/**
 * Stores the branch of a workspace in each of these repos: its own where it can write, or else the
 * default one. A desk and a triage work on the default branches.
 */
async function insertBranchesTx(
  tx: Transaction,
  {id, name, kind}: {id: string; name: string; kind: WorkspaceKind},
  repos: readonly BranchedRepo[],
): Promise<void> {
  const hasOwnBranch = kind === 'task' || kind === 'job';
  await tx.orm.public.WorkspaceBranch.createAndCount(
    repos.map(repo => ({
      workspaceId: id,
      repo: repo.name,
      branch: hasOwnBranch && repo.access !== 'read' ? `sofa/${name}` : repo.defaultBranch,
    })),
  );
}

/**
 * Queues a failed workspace again, and returns it, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is a job or a triage, or has not failed, or its project is
 *     paused.
 * @throws {DatabaseUnavailableError}
 */
export async function retryWorkspace(
  database: Database,
  idOrName: string,
): Promise<Workspace | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, name, kind, state, version} = locked;
    // A job could run next to another one of its schedule
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_FAILED',
        kind === 'job'
          ? 'Scheduled jobs cannot be retried; use sofa schedules run'
          : `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot be retried`,
      );
    }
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
      ...NO_AUTO_WAKES,
      state: 'queued',
      failureReason: null,
      endedAt: null,
      lastActiveAt: new Date(),
      version: version + 1,
    });
    return readWorkspace(tx, id);
  });
}

/**
 * Puts a running workspace to sleep, which revokes its token and host key: its pod can then be
 * deleted. Leaves one that sleeps already as it is. Returns the workspace and whether this call
 * changed it, or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is a job or a triage, or has no pod to stop.
 * @throws {DatabaseUnavailableError}
 */
export async function sleepWorkspace(
  database: Database,
  idOrName: string,
): Promise<{workspace: Workspace; isChanged: boolean} | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, locked) => {
    const {id, name, kind, state} = locked;
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_SLEEPABLE',
        `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot sleep`,
      );
    }
    if (state !== 'running' && state !== 'sleeping' && state !== 'asleep') {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_SLEEPABLE',
        `Workspace ${name} is ${state}, so it cannot sleep`,
      );
    }
    const isChanged = state === 'running';
    if (isChanged) {
      await fallAsleep(tx, locked, NO_AUTO_WAKES);
    }
    return {workspace: await readWorkspace(tx, id), isChanged};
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
  const hasSlept = await changeWorkspace(database, id, {}, async (tx, locked) => {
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
  return hasSlept ?? false;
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
 * Leaves one that runs, or is about to, as it is. Events can then wake it again. Returns the workspace,
 * or null if there is none with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is a job or a triage, can no longer or not yet run, or must
 *     start while its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function wakeWorkspace(
  database: Database,
  idOrName: string,
  scope: WorkspaceScope = {},
): Promise<Workspace | null> {
  return changeWorkspace(database, idOrName, scope, async (tx, locked) => {
    const {id, name, kind, state} = locked;
    // Both checks come before that of the pause, which does not matter to such a workspace
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_WAKEABLE',
        `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot wake`,
      );
    }
    if (!canRun(state)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_WAKEABLE',
        `Workspace ${name} is ${state}, so it cannot wake`,
      );
    }
    await wakeLocked(tx, locked, 'user');
    return readWorkspace(tx, id);
  });
}

/** The sender of a message. Events can only wake a workspace a few times without the user. */
type MessageSource = 'user' | 'event';

/** The sender of a message, and the workspaces that it can send one to. */
export interface MessageOptions extends WorkspaceScope {
  source: MessageSource;
  /** The ID of the workspace that sends it, if one does. It cannot send any to itself. */
  senderWorkspaceId?: string;
}

/** A workspace that stays asleep, as events woke it too often without the user. */
export interface WorkspaceWakeLimitEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
  occurredAt: Date;
}

/** A listener that alerts the user to a workspace that stays asleep. Called once until they use it. */
export type OnWorkspaceWakeLimit = (event: WorkspaceWakeLimitEvent) => Promise<void> | void;

/** The effect of a message on its workspace. `WorkspaceManager.finishDelivery` acts on it. */
interface WakeResult {
  /** The state that the workspace is now in, or null if it stays asleep. */
  wakeState: WorkspaceState | null;
  /** Whether this woke it. Not if it already runs, or something else woke it before. */
  didWake: boolean;
  /** Whether it stays asleep, as events woke it too often without the user. */
  wakeLimited: boolean;
  /** The event to announce after the commit, only the first time that it stays asleep. */
  wakeLimit: WorkspaceWakeLimitEvent | null;
}

/** A message that was stored, and its effect on the workspace. */
export interface MessageDelivery extends WakeResult {
  message: WorkspaceMessage;
}

/**
 * Stores a message to Pi, and wakes its workspace like `createMessageTx`. Returns null if there is no
 * workspace with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If it is the sender, a job or a triage, can no longer or not yet run,
 *     or must start while its project is paused.
 * @throws {DatabaseUnavailableError}
 */
export async function createMessage(
  database: Database,
  idOrName: string,
  text: string,
  {source, senderWorkspaceId, ...scope}: MessageOptions,
): Promise<MessageDelivery | null> {
  return changeWorkspace(database, idOrName, scope, (tx, locked) => {
    if (locked.id === senderWorkspaceId) {
      throw new WorkspaceRefusalError(
        'CANNOT_MESSAGE_SELF',
        'A workspace cannot send a message to itself',
      );
    }
    return createMessageTx(tx, locked, text, source);
  });
}

/**
 * Stores a message to the Pi of a locked workspace, and wakes the workspace if it sleeps. One from an
 * event leaves it asleep if events woke it `MAX_AUTO_WAKES_IN_A_ROW` times since the user last used it:
 * the message then waits. The caller must pass the result to `WorkspaceManager.finishDelivery` after the
 * commit.
 *
 * @throws {WorkspaceRefusalError} If it is a job or a triage, can no longer or not yet run, or must start
 *     while its project is paused. Nothing has changed then.
 */
export async function createMessageTx(
  tx: Transaction,
  locked: LockedWorkspace,
  text: string,
  source: MessageSource,
): Promise<MessageDelivery> {
  const {id, name, kind, state} = locked;
  if (isAutonomousKind(kind)) {
    throw new WorkspaceRefusalError(
      'WORKSPACE_NOT_MESSAGEABLE',
      `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot get messages`,
    );
  }
  if (!canRun(state)) {
    throw new WorkspaceRefusalError(
      'WORKSPACE_NOT_MESSAGEABLE',
      `Workspace ${name} is ${state}, so it cannot get messages`,
    );
  }
  const wake = await wakeLocked(tx, locked, source);
  // Otherwise, it could fall asleep before its pod gets the message
  if (!isAsleep(state)) {
    await updateLocked(tx, locked, {lastActiveAt: new Date()});
  }
  const message = await tx.orm.public.Message.create({workspaceId: id, text});
  return {message: toMessage(message), ...wake};
}

/**
 * Stores a message from an event like `createMessageTx`, or returns null if the workspace can get none
 * now: a job never can, nor can one that sleeps while its project is paused.
 */
export async function sendEventMessageTx(
  tx: Transaction,
  locked: LockedWorkspace,
  text: string,
): Promise<MessageDelivery | null> {
  try {
    return await createMessageTx(tx, locked, text, 'event');
  } catch (error) {
    if (error instanceof WorkspaceRefusalError) {
      return null;
    }
    throw error;
  }
}

/** Returns whether a workspace can get messages, now or once something wakes it. */
export function isMessageable({
  kind,
  state,
}: {
  kind: WorkspaceKind;
  state: WorkspaceState;
}): boolean {
  return !isAutonomousKind(kind) && canRun(state);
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
 * Stores that Pi got a message, and keeps the time of the first call if it is repeated. Changes
 * nothing if the workspace's token was `revoked` since it authenticated, or if the message is
 * `missing`: it does not exist, or belongs to another workspace.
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
      return count > 0 ? 'acknowledged' : 'missing';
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
      'kind',
      'state',
      'agentState',
      'wakeRequested',
      'autoWakesInARow',
      'autoWakeLimitedAt',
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

/** Makes a running workspace `sleeping`, and counts its wakes by events anew if `autoWakes` says so. */
function fallAsleep(
  tx: Transaction,
  locked: LockedWorkspace,
  autoWakes: Partial<typeof NO_AUTO_WAKES> = {},
): Promise<void> {
  return updateLocked(tx, locked, {
    ...STOPPED_AGENT,
    ...autoWakes,
    state: 'sleeping',
    wakeRequested: false,
    version: locked.version + 1,
  });
}

/**
 * Wakes a workspace if it is `asleep` or `sleeping`, unless its project is paused. An event only does
 * so a few times in a row, which the user ends.
 */
async function wakeLocked(
  tx: Transaction,
  locked: LockedWorkspace,
  source: MessageSource,
): Promise<WakeResult> {
  const {state, version, wakeRequested, autoWakesInARow} = locked;
  const pause = isAsleep(state) ? await findPauseOf(tx, locked) : null;
  if (pause) {
    throw pause;
  }
  // Each update delays the end of the sleep, as the reconciler waits after a change
  if (!isAsleep(state) || (state === 'sleeping' && wakeRequested)) {
    if (source === 'user') {
      await resetAutoWakes(tx, locked);
    }
    return {wakeState: state, didWake: false, wakeLimited: false, wakeLimit: null};
  }
  if (source === 'event' && autoWakesInARow >= MAX_AUTO_WAKES_IN_A_ROW) {
    const wakeLimit = await limitAutoWakes(tx, locked);
    return {wakeState: null, didWake: false, wakeLimited: true, wakeLimit};
  }

  const autoWakes = source === 'event' ? {autoWakesInARow: autoWakesInARow + 1} : NO_AUTO_WAKES;
  if (state === 'asleep') {
    await updateLocked(tx, locked, {
      ...autoWakes,
      state: 'queued',
      wakeRequested: false,
      lastActiveAt: new Date(),
      version: version + 1,
    });
    return {wakeState: 'queued', didWake: true, wakeLimited: false, wakeLimit: null};
  }
  await updateLocked(tx, locked, {...autoWakes, wakeRequested: true});
  return {wakeState: state, didWake: true, wakeLimited: false, wakeLimit: null};
}

/**
 * Stores that events can no longer wake a workspace. Returns the event to announce after the commit, or
 * null if that was stored before.
 */
async function limitAutoWakes(
  tx: Transaction,
  locked: LockedWorkspace,
): Promise<WorkspaceWakeLimitEvent | null> {
  if (locked.autoWakeLimitedAt !== null) {
    return null;
  }
  const occurredAt = new Date();
  await updateLocked(tx, locked, {autoWakeLimitedAt: occurredAt});
  const project = await tx.orm.public.Project.where({id: locked.projectId}).select('name').first();
  return {
    workspaceId: locked.id,
    workspaceName: locked.name,
    projectName: project?.name ?? '',
    occurredAt,
  };
}

/** Lets events wake a workspace again, as the user uses it. */
async function resetAutoWakes(tx: Transaction, locked: LockedWorkspace): Promise<void> {
  // Without a change, an update would still delay the end of a sleep
  if (locked.autoWakesInARow > 0 || locked.autoWakeLimitedAt !== null) {
    await updateLocked(tx, locked, NO_AUTO_WAKES);
  }
}

/**
 * Stores that the user connects to a running workspace, so that events can wake it again.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function recordConnection(database: Database, id: string): Promise<void> {
  await database.run(client =>
    client.orm.public.Workspace.where({id, state: 'running'})
      .where(({autoWakesInARow}) => autoWakesInARow.gt(0))
      .updateAndCount(NO_AUTO_WAKES),
  );
}

/** Returns the error that keeps a workspace of a project from starting now, or null. */
async function findPauseOf(tx: Transaction, {projectId}: {projectId: string}) {
  const project = await tx.orm.public.Project.where({id: projectId})
    .select('name', 'paused')
    .first();
  return project && findPause(project);
}

/** Returns whether a workspace in this state sleeps, or is about to. */
function isAsleep(state: WorkspaceState): boolean {
  return state === 'asleep' || state === 'sleeping';
}

/** Returns whether a workspace in this state runs, or will once something wakes it. */
function canRun(state: WorkspaceState): boolean {
  return state !== 'failed' && state !== 'archived' && state !== 'proposed';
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

/** A workspace whose pod has just proved who it is, locked in its current version. */
interface ServingWorkspace extends FailableWorkspace {
  kind: WorkspaceKind;
  projectId: string;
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

/** The listeners for what the failure of a workspace causes. */
export interface FailureListeners {
  onWorkspaceFailed: OnWorkspaceFailed;
  onTriggerPaused: OnTriggerPaused;
}

/** The events to announce once the failure of a workspace is committed. */
interface FailureEvents {
  workspaceFailed: WorkspaceFailedEvent;
  /** The pause of the schedule or event rule that started it, or null if there was none. */
  triggerPaused: TriggerPausedEvent | null;
}

/**
 * Marks a workspace as failed, which frees its slot, revokes its token and host key, and tells the
 * listeners. Its volume stays, for a retry or, after a job or a triage, to find out why. The links of a
 * triage are closed, so that the next event starts another one. The third failure in a row of the
 * workspaces of a schedule or an event rule pauses it. Returns false, and does nothing, if
 * the workspace's state or version has changed. An error of a listener is only logged.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function markWorkspaceFailed(
  database: Database,
  workspace: FailableWorkspace,
  failureReason: string,
  listeners: FailureListeners,
): Promise<boolean> {
  const events = await database.run(client =>
    client.transaction(async tx => {
      const trigger = await lockTriggerOfWorkspaceTx(tx, workspace.id);
      return markWorkspaceFailedTx(tx, workspace, failureReason, trigger);
    }),
  );
  if (events) {
    await announceFailure(events, listeners);
  }
  return events !== null;
}

/**
 * Does the part of `markWorkspaceFailed` that must be all or nothing. Takes what started the
 * workspace, as it must be locked before the workspace. Returns what to announce once it is committed,
 * or null if the workspace's state or version has changed.
 */
async function markWorkspaceFailedTx(
  tx: Transaction,
  {id, version, state}: FailableWorkspace,
  failureReason: string,
  trigger: LockedTrigger | null,
): Promise<FailureEvents | null> {
  const reason = toSingleLine(failureReason);
  const occurredAt = new Date();
  const count = await tx.orm.public.Workspace.where({id, version, state}).updateAndCount({
    ...STOPPED_AGENT,
    state: 'failed',
    wakeRequested: false,
    failureReason: reason,
    endedAt: occurredAt,
    version: version + 1,
  });
  if (count === 0) {
    return null;
  }

  const failed = await tx.orm.public.Workspace.where({id})
    .select('name', 'kind')
    .include('project')
    .first();
  // Without a cooldown, as nobody has looked at the event. Those of a proposal are no longer its own
  if (failed?.kind === 'triage') {
    await closeLinksOfTx(tx, id);
  }
  return {
    workspaceFailed: {
      workspaceId: id,
      workspaceName: failed?.name ?? '',
      projectName: failed?.project.name ?? '',
      failureReason: reason,
      occurredAt,
    },
    triggerPaused: trigger && (await recordTriggerFailureTx(tx, trigger, reason)),
  };
}

async function announceFailure(
  {workspaceFailed, triggerPaused}: FailureEvents,
  {onWorkspaceFailed, onTriggerPaused}: FailureListeners,
): Promise<void> {
  const {workspaceId} = workspaceFailed;
  try {
    await onWorkspaceFailed(workspaceFailed);
  } catch (error) {
    log.error('Workspace failure not announced', {workspaceId, error});
  }
  if (triggerPaused) {
    const {kind, triggerId} = triggerPaused;
    try {
      await onTriggerPaused(triggerPaused);
    } catch (error) {
      log.error('Pause not announced', {kind, triggerId, error});
    }
  }
}

/** The proof of a pod that it belongs to a workspace: the hash of the token that it sent. */
interface PodCredential {
  /** The ID of the workspace. */
  id: string;
  tokenHash: string;
}

/**
 * Archives a job or a triage that succeeded, which revokes its token, and forgets the earlier failures of
 * what started it. After a triage without a proposal, the events about the same things start no other one
 * in its project for 7 days. Returns false, and does nothing, if its token was revoked, as when it has
 * ended already.
 *
 * @throws {DatabaseUnavailableError}
 */
export function completeAutonomousWorkspace(
  database: Database,
  credential: PodCredential,
): Promise<boolean> {
  return database.run(client =>
    client.transaction(async tx => {
      await lockProjectOfWorkspaceTx(tx, {id: credential.id});
      const trigger = await lockTriggerOfWorkspaceTx(tx, credential.id);
      const running = await lockServingWorkspace(tx, credential);
      if (!running) {
        return false;
      }
      const {id, kind, projectId, version} = running;
      const now = new Date();
      if (trigger) {
        await resetTriggerFailuresTx(tx, trigger);
      }
      await tx.orm.public.Workspace.where({id}).updateAndCount({
        ...STOPPED_AGENT,
        agentState: 'done',
        state: 'archived',
        endedAt: now,
        version: version + 1,
      });
      const links = await closeLinksOfTx(tx, id);
      if (kind === 'triage') {
        const proposal = await tx.orm.public.Workspace.where({proposedByWorkspaceId: id})
          .select('id')
          .first();
        // The user decides about a proposal, and may have dismissed it already
        if (!proposal) {
          await recordCooldownsTx(tx, projectId, links, now);
        }
      }
      return true;
    }),
  );
}

/**
 * Marks a job or a triage as failed like `markWorkspaceFailed`, for the reason its pod reported. Returns false, and
 * does nothing, if its token was revoked, as when it has ended already.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function failJob(
  database: Database,
  credential: PodCredential,
  failureReason: string,
  listeners: FailureListeners,
): Promise<boolean> {
  const events = await database.run(client =>
    client.transaction(async tx => {
      const trigger = await lockTriggerOfWorkspaceTx(tx, credential.id);
      const running = await lockServingWorkspace(tx, credential);
      return running && markWorkspaceFailedTx(tx, running, failureReason, trigger);
    }),
  );
  if (events) {
    await announceFailure(events, listeners);
  }
  return events !== null;
}

/**
 * Locks the workspace of a pod whose token still works, and returns its current version: another report
 * may have changed it since the pod authenticated. Returns null if the token was revoked.
 */
async function lockServingWorkspace(
  tx: Transaction,
  {id, tokenHash}: PodCredential,
): Promise<ServingWorkspace | null> {
  const locked = await tx.orm.public.Workspace.where({id, tokenHash})
    .select('version', 'state', 'kind', 'projectId')
    .forUpdate()
    .first();
  const state = SERVING_STATES.find(serving => serving === locked?.state);
  if (!locked || !state) {
    return null;
  }
  const {version, kind, projectId} = locked;
  return {id, version, state, kind, projectId};
}

/**
 * Archives a failed job or triage that is still in this version, whose volume can then be deleted. Returns
 * whether it did.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function archiveFailedJob(
  database: Database,
  {id, version}: WorkspaceVersion,
): Promise<boolean> {
  return database.run(client =>
    client.transaction(async tx => {
      const count = await tx.orm.public.Workspace.where({
        id,
        version,
        state: 'failed',
      })
        .where(({kind}) => kind.in(['job', 'triage']))
        .updateAndCount({state: 'archived', version: version + 1});
      if (count > 0) {
        await closeLinksOfTx(tx, id);
      }
      return count > 0;
    }),
  );
}

/**
 * Links a workspace to a thing, whose events then go to it. Returns the link, or null if there is no
 * workspace with this ID or name.
 *
 * @throws {WorkspaceRefusalError} If the workspace was removed, is a job or a triage, or another open
 *     workspace or this one has such a link.
 * @throws {DatabaseUnavailableError}
 */
export async function linkWorkspace(
  database: Database,
  idOrName: string,
  link: WorkspaceLinkInput,
): Promise<WorkspaceLink | null> {
  return changeWorkspace(database, idOrName, {}, async (tx, {id, name, kind, state}) => {
    if (state === 'archived') {
      throw new WorkspaceRefusalError('WORKSPACE_ARCHIVED', `Workspace ${name} was removed`);
    }
    if (isAutonomousKind(kind)) {
      throw new WorkspaceRefusalError(
        'WORKSPACE_NOT_MESSAGEABLE',
        `Workspace ${name} is ${describeAutonomousKind(kind)}, which cannot get events`,
      );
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
 * Archives a workspace, which revokes its token and host key, and closes its links. Returns the workspace and whether this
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
          wakeRequested: false,
          autoWakeLimitedAt: null,
          tokenHash: null,
          sshHostPublicKey: null,
          // A workspace that failed before keeps the time of that
          endedAt: fns.raw`COALESCE(${workspace.endedAt}, now())`.returns('pg/timestamptz-date@1'),
          version: fns.raw`${workspace.version} + 1`.returns('pg/int4@1'),
        }));
      if (archived) {
        await closeLinksOfTx(tx, archived.id);
      }
      const row = await selectWorkspaces(tx).where(key).first();
      return row && {workspace: toWorkspace(row), isChanged: archived !== null};
    }),
  );
}

/**
 * Gives the free slots to the workspaces that have waited longest, which are then `starting`. A
 * workspace that must wait for its project does not hold up the others. A desk neither needs nor takes
 * one of its project's `maxWorkspaces`. Calls `onStarting` for each, with the transaction that changes
 * it.
 *
 * Then starts a prepare if one is requested and none runs: that of the project whose copy is the
 * oldest. Calls `onPreparing` for it. Without that, no prepare starts.
 *
 * @throws {DatabaseUnavailableError}
 */
export async function fillSlots(
  database: Database,
  onStarting: (transaction: SqlExecutor, workspace: WorkspaceVersion) => Promise<void>,
  onPreparing?: (transaction: SqlExecutor, prepare: StartingPrepare) => Promise<void>,
): Promise<void> {
  await database.run(client =>
    client.transaction(async tx => {
      await lockInTransaction(tx, ADVISORY_LOCKS.fillSlots);

      const active = await tx.orm.public.Workspace.where(({state}) => state.in(ACTIVE_STATES))
        .select('kind', 'projectId')
        .all();
      const activeCounts = new Map<string, number>();
      const countActive = (kind: WorkspaceKind, projectId: string) => {
        if (kind !== 'desk') {
          activeCounts.set(projectId, (activeCounts.get(projectId) ?? 0) + 1);
        }
      };
      for (const {kind, projectId} of active) {
        countActive(kind, projectId);
      }

      const queued = await tx.orm.public.Workspace.where({state: 'queued'})
        .select('id', 'version', 'kind', 'projectId')
        .include('project')
        .orderBy([workspace => workspace.createdAt.asc(), workspace => workspace.id.asc()])
        .all();
      for (const {id, version, kind, projectId, project} of queued) {
        const hasSlot =
          !project.paused &&
          (kind === 'desk' ||
            (activeCounts.get(projectId) ?? 0) < (project.maxWorkspaces ?? Infinity));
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
          countActive(kind, projectId);
          await onStarting(sqlExecutor(tx), starting);
        }
      }

      const prepare = onPreparing && (await takePrepareSlot(tx));
      if (prepare) {
        await onPreparing(sqlExecutor(tx), prepare);
      }
    }),
  );
}

/** A workspace that is `starting`, with what only its pod needs to know. */
interface StartingWorkspace {
  workspace: Workspace;
  /** The ID of its user, or null if it has none. */
  userId: string | null;
  /** The token of its previews. */
  previewToken: string;
  /**
   * The prepare whose copy it starts from: the latest of its project, until the workspace has run
   * once. Null if it must keep its files, is a desk or a triage, or if there is no copy.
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
    const usesCopy = row.kind !== 'desk' && row.kind !== 'triage';
    const preparedRunId =
      usesCopy && row.firstStartedAt === null ? row.project?.preparedRunId : null;
    return {
      workspace: toWorkspace(row),
      userId: row.userId,
      previewToken: row.previewToken,
      preparedRunId: preparedRunId ?? null,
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
export interface AuthenticatedWorkspace extends WorkspaceVersion, PodCredential {
  kind: WorkspaceKind;
  state: ServingState;
  workspaceName: string;
  /** The ID of its user, or null if it has none. */
  userId: string | null;
  projectId: string;
  projectName: string;
  /** The URL of its project's Metorial endpoint with the tools that only read, if there is one. */
  readToolsUrl: string | null;
  /** The URL of its project's Metorial endpoint with all tools, if there is one. */
  writeToolsUrl: string | null;
  /** The URL of its project's Metorial endpoint for desks, if there is one. */
  deskToolsUrl: string | null;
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
      .select('id', 'name', 'version', 'kind', 'state', 'tokenHash', 'userId')
      .include('project', project =>
        project
          .select('id', 'name', 'readToolsUrl', 'writeToolsUrl', 'deskToolsUrl')
          .include('repos', repos =>
            repos.select('url', 'access').orderBy(repo => repo.position.asc()),
          ),
      )
      .first(),
  );
  // Postgres does not allow a missing project, which the types cannot tell
  if (!row?.project || !isSameToken(row.tokenHash, hash)) {
    return null;
  }
  const state = SERVING_STATES.find(serving => serving === row.state);
  if (!state) {
    return null;
  }
  const {id, name: workspaceName, version, kind, userId, project} = row;
  const {
    id: projectId,
    name: projectName,
    readToolsUrl,
    writeToolsUrl,
    deskToolsUrl,
    repos,
  } = project;
  return {
    id,
    version,
    kind,
    state,
    tokenHash: hash,
    workspaceName,
    userId,
    projectId,
    projectName,
    readToolsUrl,
    writeToolsUrl,
    deskToolsUrl,
    repos,
  };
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
 * active. After a key press, events can wake it again. Keeps the last output of an earlier report if this
 * one has none. Tells `onWorkspaceWaiting` if the workspace runs and has just begun to wait for the user.
 * An error of `onWorkspaceWaiting` is only logged. Returns false if its token was revoked since it
 * authenticated.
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
    userActivity = false,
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
      const isActive = activity || userActivity || isStarted || agentState !== previous.agentState;
      await workspaces.updateAndCount({
        agentState,
        waitingFor: agentState === 'waiting' ? waitingFor : null,
        ...(isActive ? {lastActiveAt: new Date()} : {}),
        // Not after the work of Pi, which also follows from events
        ...(userActivity ? NO_AUTO_WAKES : {}),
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

/** Returns the query of workspaces with everything `toWorkspace` needs. */
function selectWorkspaces(client: Client | Transaction) {
  return client.orm.public.Workspace.include('project', project =>
    project
      .select('name', 'preparedRunId')
      .include('repos', repos => repos.select('name').orderBy(repo => repo.position.asc())),
  )
    .include('user', user => user.select('tailscaleLogin', 'name'))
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
    user: user && {login: user.tailscaleLogin, name: user.name},
    kind: row.kind,
    state: row.state,
    agentState: row.agentState,
    waitingFor: row.waitingFor,
    prompt: row.prompt,
    proposalSummary: row.proposalSummary,
    failureReason: row.failureReason,
    branches: row.branches.toSorted((a, b) => position(a.repo) - position(b.repo)),
    scheduleId: row.scheduleId,
    eventRuleId: row.eventRuleId,
    links: row.links.map(link => toWorkspaceLink(link)),
    endedAt: row.endedAt?.toISOString() ?? null,
    autoWakesInARow: row.autoWakesInARow,
    autoWakeLimitedAt: row.autoWakeLimitedAt?.toISOString() ?? null,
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
