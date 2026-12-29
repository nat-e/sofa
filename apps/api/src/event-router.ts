import type {IngestEventResponse} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {formatEventMessage, type NormalizedEvent} from './event-normalizer.ts';
import {
  closeOpenLinkTx,
  findLinkedWorkspaceTx,
  findWorkspaceOfBranchTx,
  linkWorkspaceOfBranchTx,
  matchEventRulesTx,
  projectExists,
  recordEventTx,
} from './event-store.ts';
import {log} from './log.ts';
import {type WorkspaceRefusalCode, WorkspaceRefusalError} from './refusal.ts';
import {isSelf, type SelfIdentity} from './self-actor.ts';
import {
  createMessageTx,
  createWorkspaceTx,
  isAsleep,
  lockWorkspaceTx,
  randomWorkspaceName,
} from './workspace-store.ts';

/**
 * The refusals that only another transaction causes, once it has committed. Each ends by itself: the next
 * try finds the open link, leaves out the paused project and the workspace that stopped, and makes another
 * name.
 */
const CONFLICTS: ReadonlySet<WorkspaceRefusalCode> = new Set([
  'PROJECT_PAUSED',
  'WORKSPACE_ALREADY_EXISTS',
  'WORKSPACE_LINK_ALREADY_OPEN',
  'WORKSPACE_NOT_RUNNING',
]);

/** An error thrown when an event names a project that does not exist. */
export class EventProjectNotFoundError extends Error {
  override readonly name = 'EventProjectNotFoundError';
}

interface EventRouterOptions {
  database: Database;
  /** The listener for each workspace that now waits for a slot. */
  onWorkspaceQueued: () => Promise<void>;
  /** The names of Sofa, whose own events are dropped. */
  self: SelfIdentity;
}

/** The result of an event. */
type Outcome = IngestEventResponse['outcome'];

/** The result of an event, for the fields that it has. */
interface Routing {
  outcome: Outcome;
  workspaceId?: string;
  ruleId?: string;
  reason?: string;
}

/**
 * The router that sends each event as a message: to the open workspace that is about the same thing, or
 * else to a new one if it matches the event rule of a project.
 */
export class EventRouter {
  private readonly database: Database;
  private readonly onWorkspaceQueued: () => Promise<void>;
  private readonly self: SelfIdentity;

  constructor({database, onWorkspaceQueued, self}: EventRouterOptions) {
    this.database = database;
    this.onWorkspaceQueued = onWorkspaceQueued;
    this.self = self;
  }

  /**
   * Handles an event once, however often it comes, and returns what became of it. An event whose
   * handling fails leaves nothing behind, so that its sender can try again.
   *
   * @throws {EventProjectNotFoundError}
   * @throws {DatabaseUnavailableError}
   */
  async handle(event: NormalizedEvent): Promise<IngestEventResponse> {
    const {dedupKey, source, eventType, projectHint} = event;
    // Before the event is stored, so that it can come again once its project is right
    if (projectHint !== null && !(await projectExists(this.database, projectHint))) {
      throw new EventProjectNotFoundError(`Project ${projectHint} not found`);
    }

    const {
      outcome,
      workspaceId = null,
      ruleId = null,
      reason = null,
    } = await this.routeInTransaction(event);
    if (outcome === 'started_workspace' || outcome === 'woke_workspace') {
      await this.onWorkspaceQueued();
    }

    // Never the texts of the event, which are those of strangers
    log.info('Event', {
      eventId: dedupKey,
      source,
      eventType,
      outcome,
      workspaceId,
      ruleId,
      reason,
    });
    return {ok: true, outcome, workspaceId, ruleId, reason};
  }

  /**
   * Routes an event, all or nothing. Starts over if something has changed meanwhile: most often, another
   * event about the same thing has just started a workspace, which this one then finds.
   */
  private async routeInTransaction(event: NormalizedEvent): Promise<Routing> {
    while (true) {
      try {
        return await this.database.run(client => client.transaction(tx => this.route(tx, event)));
      } catch (error) {
        if (!(error instanceof WorkspaceRefusalError && CONFLICTS.has(error.code))) {
          throw error;
        }
      }
    }
  }

  private async route(tx: Transaction, event: NormalizedEvent): Promise<Routing> {
    if (!(await recordEventTx(tx, event))) {
      return {outcome: 'deduped'};
    }

    // Both also for what Sofa does itself, as they wake nobody
    if (event.autoLinkBranch) {
      await linkWorkspaceOfBranchTx(tx, event, event.autoLinkBranch);
    }
    if (event.closesLink) {
      const workspaceId = await closeOpenLinkTx(tx, event.closesLink);
      if (workspaceId !== null) {
        return {outcome: 'ignored', workspaceId, reason: 'link_closed'};
      }
    }

    if (!event.allowSelfActor && event.actor !== null && isSelf(event.actor, this.self)) {
      return {outcome: 'ignored', reason: 'self_actor'};
    }

    let workspaceId = await findLinkedWorkspaceTx(tx, event.links);
    if (workspaceId === null && event.fallbackToBranch) {
      workspaceId = await findWorkspaceOfBranchTx(tx, event);
    }
    if (workspaceId !== null && event.skipsWorkspace) {
      return {outcome: 'ignored', workspaceId, reason: 'no_message'};
    }
    if (workspaceId !== null) {
      return sendToWorkspace(tx, event, workspaceId);
    }
    return event.skipsRules ? {outcome: 'no_match'} : startWorkspaces(tx, event);
  }
}

/** Stores the message of an event in the workspace that is about the same thing, and wakes it. */
async function sendToWorkspace(
  tx: Transaction,
  event: NormalizedEvent,
  workspaceId: string,
): Promise<Routing> {
  const locked = await lockWorkspaceTx(tx, workspaceId);
  if (!locked) {
    return {outcome: 'ignored', workspaceId, reason: 'workspace_not_messageable'};
  }
  try {
    await createMessageTx(tx, locked, formatEventMessage(event));
  } catch (error) {
    const reason = refusalReason(error);
    if (reason === null) {
      throw error;
    }
    // Not an error for the sender, which would send the event again for hours
    return {outcome: 'ignored', workspaceId, reason};
  }
  const outcome = isAsleep(locked.state) ? 'woke_workspace' : 'messaged_workspace';
  return {outcome, workspaceId};
}

/**
 * Creates a workspace for an event in each project with a rule that it matches, or only in the first one
 * if the event is about a thing, as only one open workspace can be. Returns the first of them, as the
 * answer only has room for one.
 */
async function startWorkspaces(tx: Transaction, event: NormalizedEvent): Promise<Routing> {
  let started: Routing | undefined;
  for (const {id: ruleId, project, userId, label, prompt} of await matchEventRulesTx(tx, event)) {
    const workspace = await createWorkspaceTx(
      tx,
      {
        project,
        name: randomWorkspaceName(label ?? event.eventType),
        prompt: `${prompt}\n\n${formatEventMessage(event)}`,
        links: [...event.links],
      },
      userId,
    );
    // Null if the project was just deleted
    if (workspace) {
      started ??= {outcome: 'started_workspace', workspaceId: workspace.id, ruleId};
      if (event.links.length > 0) {
        break;
      }
    }
  }
  return started ?? {outcome: 'no_match'};
}

/** Returns the code of the reason why a workspace cannot get an event, or null for another error. */
function refusalReason(error: unknown): string | null {
  if (!(error instanceof WorkspaceRefusalError)) {
    return null;
  }
  switch (error.code) {
    case 'PROJECT_PAUSED':
      return 'project_paused';
    case 'WORKSPACE_NOT_MESSAGEABLE':
      return 'workspace_not_messageable';
    default:
      return null;
  }
}
