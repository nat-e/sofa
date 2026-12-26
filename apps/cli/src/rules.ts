import {
  type EventRule,
  type EventRuleListResponse,
  type EventSource,
  EventSourceSchema,
  formatEventRuleYaml,
  parseEventRuleYaml,
} from '@sofa/contract';
import {createEventRule, fetchEventRule, updateEventRule} from './api.ts';
import {CliError, formatDetails} from './cli-error.ts';
import {editText} from './editor.ts';
import {formatTable} from './table.ts';
import type {Terminal} from './terminal.ts';
import {readText, requireInteractive, type TextSource} from './text-source.ts';

/** Returns a table of event rules. */
export function formatEventRules({eventRules}: EventRuleListResponse): string {
  if (eventRules.length === 0) {
    return 'No event rules.';
  }
  return formatTable([
    ['ID', 'PROJECT', 'SOURCE', 'EVENT', 'LABEL', 'FAILURES', 'PAUSED'],
    ...eventRules.map(({id, project, source, eventType, label, failuresInARow, paused}) => [
      id,
      project,
      source,
      eventType,
      label ?? '-',
      `${failuresInARow}`,
      paused ? 'yes' : 'no',
    ]),
  ]);
}

/** Returns the text that tells the user which rule a command was about. */
export function describeEventRule({id, project, source, eventType, label}: EventRule): string {
  const events = `${source}/${eventType}${label === null ? '' : ` with label ${label}`}`;
  return `rule ${id} (${events} in ${project})`;
}

/**
 * Returns the source of events with this name.
 *
 * @throws {CliError} If there is none.
 */
export function parseEventSource(name: string): EventSource {
  const {data} = EventSourceSchema.safeParse(name);
  if (!data) {
    throw new CliError(
      `Unknown source ${name}: it must be ${EventSourceSchema.options.join(', ')}. See sofa --help`,
    );
  }
  return data;
}

/** The fields of a new event rule, besides its prompt. */
interface NewEventRuleFields {
  project: string;
  source: EventSource;
  eventType: string;
  label: string | null;
}

/**
 * Creates an event rule, whose prompt the user writes in an editor if it comes from nowhere else.
 * Returns it, or null if the user wrote none.
 *
 * @throws {CliError} If the rule is invalid or cannot be created.
 */
export async function createEventRuleWithPrompt(
  apiUrl: string,
  fields: NewEventRuleFields,
  promptSource: TextSource | null,
  terminal: Terminal,
): Promise<EventRule | null> {
  if (promptSource) {
    const prompt = await readText(promptSource, terminal);
    return createEventRule(apiUrl, {...fields, prompt});
  }
  requireInteractive(terminal, 'Pass the prompt with --prompt <text> or --file <path>');
  return editText(
    'prompt.md',
    '',
    async prompt => (prompt.trim() ? createEventRule(apiUrl, {...fields, prompt}) : null),
    terminal,
  );
}

/** The changes to an event rule, besides its prompt. */
interface EventRuleFieldChanges {
  source?: EventSource;
  eventType?: string;
  /** The new label, or null to remove it. */
  label?: string | null;
}

/**
 * Changes the given fields of an event rule, or those that the user changes in an editor if there are
 * none. Returns the rule, or null if the user changed nothing.
 *
 * @throws {CliError} If the rule is missing or invalid, or cannot be changed.
 */
export async function editEventRule(
  apiUrl: string,
  id: string,
  fields: EventRuleFieldChanges,
  promptSource: TextSource | null,
  terminal: Terminal,
): Promise<EventRule | null> {
  if (promptSource || Object.values(fields).some(value => value !== undefined)) {
    const prompt = promptSource ? await readText(promptSource, terminal) : undefined;
    return updateEventRule(apiUrl, id, {...fields, prompt});
  }
  requireInteractive(terminal, 'Pass the changes as options. See sofa --help');
  return editText(
    'event-rule.yaml',
    formatEventRuleYaml(await fetchEventRule(apiUrl, id)),
    async yaml => {
      const result = parseEventRuleYaml(yaml);
      if (!result.ok) {
        throw new CliError(['Invalid event rule:', ...formatDetails(result.errors)].join('\n'));
      }
      return updateEventRule(apiUrl, id, result.changes);
    },
    terminal,
  );
}
