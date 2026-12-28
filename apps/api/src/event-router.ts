import type {IngestEventResponse} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {formatEventMessage, type NormalizedEvent} from './event-normalizer.ts';
import {
  closeOpenLinkTx,
  findLinkedWorkspaceTx,
  findWorkspaceOfBranchTx,
  linkWorkspaceOfBranchTx,
  type MatchedRule,
  matchEventRulesTx,
  projectExists,
  recordEventTx,
} from './event-store.ts';
import {log} from './log.ts';
import {WorkspaceRefusalError} from './refusal.ts';
import {isSelf, type SelfIdentity} from './self-actor.ts';
import type {WorkspaceManager} from './workspace-manager.ts';
import {createMessageTx, lockWorkspaceTx, type MessageDelivery} from './workspace-store.ts';

/** A function to call once a transaction is committed. */
type AfterCommit = () => Promise<void> | void;

/** An event that matches a rule, as no open workspace is about the same thing. */
export interface RuleMatch {
  rule: MatchedRule;
  event: NormalizedEvent;
  projectId: string;
}

/** The result of a match, which counts once the transaction is committed. */
export type EventRuleHandlerResult =
  | {action: 'queued_triage'; workspaceId: string; afterCommit?: AfterCommit}
  | {action: 'logged_only'; afterCommit?: AfterCommit}
  /** An event without an effect, for the reason with this code. */
  | {action: 'ignored'; reason: string};

/** A listener that reacts to the events that match a rule. */
export interface EventRuleHandler {
  /**
   * Reacts to a match in the transaction that stores the event: an error undoes both, and the event can
   * come again. Must not wait for anything but Postgres.
   */
  handleMatchedRule(tx: Transaction, match: RuleMatch): Promise<EventRuleHandlerResult>;
}

/** An `EventRuleHandler` that only logs each match. */
const LOG_MATCHES: EventRuleHandler = {
  async handleMatchedRule(_tx, {rule, event, projectId}) {
    const {source, eventType, dedupKey} = event;
    return {
      action: 'logged_only',
      afterCommit() {
        log.info('Event rule matched', {ruleId: rule.id, projectId, source, eventType, dedupKey});
      },
    };
  },
};

/** An error thrown when an event names a project that does not exist. */
export class EventProjectNotFoundError extends Error {
  override readonly name = 'EventProjectNotFoundError';
}

interface EventRouterOptions {
  database: Database;
  workspaces: WorkspaceManager;
  /** The names of Sofa, whose own events are dropped. */
  self: SelfIdentity;
  /** The listener for the events that match a rule. By default, they are only logged. */
  ruleHandler?: EventRuleHandler;
}

/** The result of an event. */
type Outcome = IngestEventResponse['outcome'];

/** The result of an event, with what to do once it is committed. */
interface Routing {
  outcome: Outcome;
  workspaceId?: string;
  ruleId?: string;
  reason?: string;
  afterCommit?: AfterCommit[];
}

/**
 * The router that takes each event to the open workspace that is about the same thing, as a message that
 * wakes it, or else to the event rules of projects.
 */
export class EventRouter {
  private readonly database: Database;
  private readonly workspaces: WorkspaceManager;
  private readonly self: SelfIdentity;
  private readonly ruleHandler: EventRuleHandler;

  constructor({database, workspaces, self, ruleHandler = LOG_MATCHES}: EventRouterOptions) {
    this.database = database;
    this.workspaces = workspaces;
    this.self = self;
    this.ruleHandler = ruleHandler;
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
      afterCommit = [],
    } = await this.database.run(client => client.transaction(tx => this.route(tx, event)));

    for (const callback of afterCommit) {
      try {
        await callback();
      } catch (error) {
        log.error('Event not followed up', {eventId: dedupKey, error});
      }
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
      return this.sendToWorkspace(tx, event, workspaceId);
    }
    return event.skipsRules ? {outcome: 'no_match'} : this.applyRules(tx, event);
  }

  /** Stores the message of an event in the workspace that is about the same thing, and wakes it. */
  private async sendToWorkspace(
    tx: Transaction,
    event: NormalizedEvent,
    workspaceId: string,
  ): Promise<Routing> {
    const locked = await lockWorkspaceTx(tx, workspaceId);
    if (!locked) {
      return {outcome: 'ignored', workspaceId, reason: 'workspace_not_messageable'};
    }
    let delivery: MessageDelivery;
    try {
      delivery = await createMessageTx(tx, locked, formatEventMessage(event), 'event');
    } catch (error) {
      const reason = refusalReason(error);
      if (reason === null) {
        throw error;
      }
      // Not an error for the sender, which would send the event again for hours
      return {outcome: 'ignored', workspaceId, reason};
    }
    return {
      outcome: delivery.didWake ? 'woke_workspace' : 'messaged_workspace',
      workspaceId,
      reason: delivery.wakeLimited ? 'wake_limit' : undefined,
      afterCommit: [() => this.workspaces.finishDelivery(delivery)],
    };
  }

  /** Gives an event to the handler for each rule that it matches, at most one for each project. */
  private async applyRules(tx: Transaction, event: NormalizedEvent): Promise<Routing> {
    const afterCommit: AfterCommit[] = [];
    const routings: Routing[] = [];
    for (const rule of await matchEventRulesTx(tx, event)) {
      const {projectId} = rule;
      const result = await this.ruleHandler.handleMatchedRule(tx, {rule, event, projectId});
      if (result.action === 'ignored') {
        routings.push({outcome: 'ignored', reason: result.reason});
        continue;
      }
      if (result.afterCommit) {
        afterCommit.push(result.afterCommit);
      }
      routings.push(
        result.action === 'queued_triage'
          ? {outcome: 'queued_triage', workspaceId: result.workspaceId, ruleId: rule.id}
          : {outcome: 'matched_rule', ruleId: rule.id},
      );
    }
    // The answer only has room for one: the first triage, or else the first match
    const answer =
      routings.find(({outcome}) => outcome === 'queued_triage') ??
      routings.find(({outcome}) => outcome === 'matched_rule') ??
      routings[0];
    return {...(answer ?? {outcome: 'no_match'}), afterCommit};
  }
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
