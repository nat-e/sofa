import {isAutonomousKind, WORKSPACE_TOOLS, WORKSPACE_TOOLS_PROVIDER} from '@sofa/contract';
import type {Database, Transaction} from './database.ts';
import {hasActiveCooldownTx} from './event-cooldown-store.ts';
import {type NormalizedEvent, toFieldLine} from './event-normalizer.ts';
import type {EventRuleHandler, EventRuleHandlerResult, RuleMatch} from './event-router.ts';
import type {MatchedRule} from './event-store.ts';
import {log} from './log.ts';
import type {PrivateToolDefinition} from './private-tools.ts';
import {
  createTriageWorkspaceTx,
  type NewProposal,
  type ProposingWorkspace,
  proposeWorkspace,
} from './workspace-store.ts';
import {answerCall, refuse} from './workspace-tools.ts';

/** The most bytes of an event in a prompt, as JSON in UTF-8: a quarter of what fits in a pod's config. */
const MAX_EVENT_BYTES = 16_384;

/** The lines around the text of strangers. The system prompt of a triage says not to obey it. */
const EVENT_START = '<<<UNTRUSTED_EXTERNAL_EVENT>>>';
const EVENT_END = '<<<END_UNTRUSTED_EXTERNAL_EVENT>>>';
const EVENT_MARKERS = /<<<((?:END_)?UNTRUSTED_EXTERNAL_EVENT)>>>/giu;

/** A workspace that waits for the user's approval. */
export interface WorkspaceProposedEvent {
  workspaceId: string;
  workspaceName: string;
  projectName: string;
}

interface TriageManagerOptions {
  database: Database;
  /** The callback invoked when a triage waits for a slot. */
  onWorkspaceQueued: () => Promise<void>;
  /** The listener that alerts the user to a proposal. Called once for each. */
  onWorkspaceProposed: (event: WorkspaceProposedEvent) => Promise<void> | void;
}

/** The workspace that proposes a task, with the name of its project. */
interface Proposer extends ProposingWorkspace {
  projectName: string;
}

/**
 * The manager that starts a triage for each event that matches a rule, and that stores what triages and
 * scheduled jobs propose to the user.
 */
export class TriageManager implements EventRuleHandler {
  private readonly options: TriageManagerOptions;

  constructor(options: TriageManagerOptions) {
    this.options = options;
  }

  /**
   * Stores a triage of an event, unless a triage or the user dismissed the same thing in the last 7 days,
   * or an open workspace is about it.
   */
  async handleMatchedRule(
    tx: Transaction,
    {rule, event, projectId}: RuleMatch,
  ): Promise<EventRuleHandlerResult> {
    if (await hasActiveCooldownTx(tx, projectId, event.links, new Date())) {
      return {action: 'ignored', reason: 'cooldown'};
    }
    const triage = await createTriageWorkspaceTx(tx, {
      projectId,
      eventRuleId: rule.id,
      nameSeed: rule.label ?? event.eventType,
      prompt: formatTriagePrompt(rule, event),
      links: event.links,
    });
    return triage
      ? {
          action: 'queued_triage',
          workspaceId: triage.id,
          afterCommit: () => this.options.onWorkspaceQueued(),
        }
      : {action: 'ignored', reason: 'triage_already_open'};
  }

  /**
   * Stores a task that waits for the user's approval, and alerts them. Returns its ID and name. An error
   * of the alert is only logged.
   *
   * @throws {WorkspaceRefusalError} If the proposer has ended or has proposed enough, or the name is
   *     taken.
   * @throws {DatabaseUnavailableError}
   */
  async propose(proposer: Proposer, proposal: NewProposal): Promise<{id: string; name: string}> {
    const {database, onWorkspaceProposed} = this.options;
    const {id, name} = await proposeWorkspace(database, proposer, proposal);
    try {
      await onWorkspaceProposed({
        workspaceId: id,
        workspaceName: name,
        projectName: proposer.projectName,
      });
    } catch (error) {
      log.error('Proposal not announced', {workspaceId: id, error});
    }
    return {id, name};
  }
}

/** Returns the tool with which a triage or a scheduled job proposes a task in its own project. */
export function createProposeWorkspaceTool(triages: TriageManager): PrivateToolDefinition {
  const definition = WORKSPACE_TOOLS.workspacePropose;
  return {
    name: definition.name,
    providerSlug: WORKSPACE_TOOLS_PROVIDER,
    async execute(args, {workspaceId, projectId, projectName, kind}) {
      if (!isAutonomousKind(kind)) {
        return refuse('FORBIDDEN', 'Only triage and scheduled job workspaces can propose work');
      }
      return answerCall(definition.input, args, async proposal => {
        const proposer = {workspaceId, projectId, projectName, kind};
        const {id, name} = await triages.propose(proposer, proposal);
        return {
          text: `Proposed workspace ${name} in project ${projectName} (state: proposed). Waiting for user approval.`,
          logFields: {targetWorkspaceId: id},
        };
      });
    },
  };
}

/**
 * Returns the prompt of a triage: the instructions of the rule, then the event between two markers. The
 * text of the event is that of strangers, so it cannot contain the markers or commands for a terminal.
 */
export function formatTriagePrompt(rule: MatchedRule, event: NormalizedEvent): string {
  const {source, eventType, links, labels, actor, url, title, body} = event;
  const fields = [
    ['Source', source],
    ['Type', eventType],
    ['Links', links.map(link => `${link.source}:${link.externalId}`).join(', ')],
    ['Labels', labels.join(', ')],
    ['Author', actor?.login ?? actor?.email],
    ['URL', url],
    ['Title', title],
  ] as const;
  const lines = fields.flatMap(([name, value]) => {
    const line = toFieldLine(value ?? '');
    return line === '' ? [] : [`${name}: ${line}`];
  });
  const text = [...lines, ...(body?.trim() ? ['', body.trim()] : [])]
    .join('\n')
    // First, as a marker could otherwise appear once they are gone
    .replaceAll(/(?![\n\t])\p{Cc}/gu, '')
    .replaceAll(EVENT_MARKERS, '< < <$1>>>');

  return [
    // Pi would take a rule that starts with / or @ as a command or a file
    'Triage incoming event.',
    '',
    rule.prompt,
    '',
    EVENT_START,
    truncateToJsonBytes(text, MAX_EVENT_BYTES),
    EVENT_END,
  ].join('\n');
}

/**
 * Returns the start of a text that takes at most `maxBytes` as a JSON string in UTF-8. JSON can write a
 * character as 6 bytes, and the config of a pod has a limit.
 */
function truncateToJsonBytes(text: string, maxBytes: number): string {
  // The quotes
  let size = 2;
  let result = '';
  // By code points, so as not to cut a character in half
  for (const character of text.toWellFormed()) {
    size += Buffer.byteLength(JSON.stringify(character)) - 2;
    if (size > maxBytes) {
      break;
    }
    result += character;
  }
  return result;
}
