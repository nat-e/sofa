import {type ValidationDetail, validationDetails} from './error.ts';
import {
  type EventSource,
  type UpdateEventRuleRequest,
  UpdateEventRuleRequestSchema,
} from './events.ts';
import {formatYaml, readYaml} from './yaml.ts';

/** Valid changes to an event rule, or everything wrong with them. */
export type ParseEventRuleResult =
  {ok: true; changes: UpdateEventRuleRequest} | {ok: false; errors: ValidationDetail[]};

/** Reads and validates the YAML with the changes to an event rule. */
export function parseEventRuleYaml(source: string): ParseEventRuleResult {
  const yaml = readYaml(source);
  if (!yaml.ok) {
    return yaml;
  }
  const result = UpdateEventRuleRequestSchema.safeParse(yaml.value);
  return result.success
    ? {ok: true, changes: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/** The fields of an event rule that can change. */
interface EventRuleFields {
  source: EventSource;
  eventType: string;
  label: string | null;
  prompt: string;
}

/** Returns the fields of an event rule that can change, as YAML that `parseEventRuleYaml` reads. */
export function formatEventRuleYaml({source, eventType, label, prompt}: EventRuleFields): string {
  return formatYaml({source, eventType, label, prompt});
}
