import {type ValidationDetail, validationDetails} from './error.ts';
import {type UpdateScheduleRequest, UpdateScheduleRequestSchema} from './schedule.ts';
import {formatYaml, readYaml} from './yaml.ts';

/** Valid changes to a schedule, or everything wrong with them. */
export type ParseScheduleResult =
  {ok: true; changes: UpdateScheduleRequest} | {ok: false; errors: ValidationDetail[]};

/** Reads and validates the YAML with the changes to a schedule. */
export function parseScheduleYaml(source: string): ParseScheduleResult {
  const yaml = readYaml(source);
  if (!yaml.ok) {
    return yaml;
  }
  const result = UpdateScheduleRequestSchema.safeParse(yaml.value);
  return result.success
    ? {ok: true, changes: result.data}
    : {ok: false, errors: validationDetails(result.error)};
}

/** Returns the fields of a schedule that can change, as YAML that `parseScheduleYaml` reads. */
export function formatScheduleYaml({
  name,
  cron,
  timeZone,
  prompt,
}: Required<UpdateScheduleRequest>): string {
  return formatYaml({name, cron, timeZone, prompt});
}
