import {
  formatScheduleYaml,
  parseScheduleYaml,
  type Schedule,
  ScheduleIdSchema,
  type ScheduleListResponse,
} from '@sofa/contract';
import {createSchedule, fetchSchedule, fetchSchedules, updateSchedule} from './api.ts';
import {CliError, formatDetails} from './cli-error.ts';
import {editText} from './editor.ts';
import {formatTable} from './table.ts';
import {readTextFile, type Terminal} from './terminal.ts';

/** Returns a table of schedules, with the times of their last jobs in UTC. */
export function formatSchedules({schedules}: ScheduleListResponse): string {
  if (schedules.length === 0) {
    return 'No schedules.';
  }
  return formatTable([
    ['PROJECT', 'NAME', 'CRON', 'TZ', 'FAILURES', 'PAUSED', 'LAST RUN'],
    ...schedules.map(({project, name, cron, timeZone, failuresInARow, paused, lastRunAt}) => [
      project,
      name,
      cron,
      timeZone,
      `${failuresInARow}`,
      paused ? 'yes' : 'no',
      lastRunAt?.slice(0, 16).replace('T', ' ') ?? '-',
    ]),
  ]);
}

/** Returns the text that refers to a schedule, whatever the names of the others. */
export function scheduleRef({project, name}: Schedule): string {
  return `${project}/${name}`;
}

/**
 * Returns the ID of the schedule that the user refers to: by its ID, `<project>/<name>`, or only its
 * name if no other project has one with it.
 *
 * @throws {CliError} If there is none or several, or the API is unreachable or refuses.
 */
export async function resolveScheduleId(apiUrl: string, ref: string): Promise<string> {
  if (ScheduleIdSchema.safeParse(ref).success) {
    return ref;
  }
  // Neither name can have a slash
  const slash = ref.indexOf('/');
  const project = slash === -1 ? undefined : ref.slice(0, slash);
  const name = ref.slice(slash + 1);
  const {schedules} = await fetchSchedules(apiUrl, project);
  const [schedule, ...others] = schedules.filter(candidate => candidate.name === name);
  if (!schedule) {
    throw new CliError(`Schedule ${ref} not found`);
  }
  if (others.length > 0) {
    const refs = [schedule, ...others].map(candidate => scheduleRef(candidate)).join(', ');
    throw new CliError(`Several projects have a schedule ${ref}. Choose one: ${refs}`);
  }
  return schedule.id;
}

/** The place that a prompt comes from: an option or a file. */
type PromptSource = {text: string} | {file: string};

/**
 * Returns where the options say that the prompt is, or null if they do not.
 *
 * @throws {CliError} If they name two places.
 */
export function readPromptOptions({
  prompt,
  file,
}: {
  prompt?: string;
  file?: string;
}): PromptSource | null {
  if (prompt !== undefined && file !== undefined) {
    throw new CliError('Choose --prompt or --file. See sofa --help');
  }
  if (prompt !== undefined) {
    return {text: prompt};
  }
  return file === undefined ? null : {file};
}

/** Returns the prompt that an option has or refers to. */
async function readPrompt(source: PromptSource, terminal: Terminal): Promise<string> {
  return 'text' in source ? source.text : readTextFile(source.file, terminal);
}

/** The fields of a new schedule, besides its prompt. */
interface NewScheduleFields {
  project: string;
  name: string;
  cron: string;
  timeZone: string;
}

/**
 * Creates a schedule, whose prompt the user writes in an editor if it comes from nowhere else. Returns
 * it, or null if the user wrote none.
 *
 * @throws {CliError} If the schedule is invalid or cannot be created.
 */
export async function createScheduleWithPrompt(
  apiUrl: string,
  fields: NewScheduleFields,
  promptSource: PromptSource | null,
  terminal: Terminal,
): Promise<Schedule | null> {
  if (promptSource) {
    const prompt = await readPrompt(promptSource, terminal);
    return createSchedule(apiUrl, {...fields, prompt});
  }
  requireInteractive(terminal, 'Pass the prompt with --prompt <text> or --file <path>');
  return editText(
    'prompt.md',
    '',
    async prompt => (prompt.trim() ? createSchedule(apiUrl, {...fields, prompt}) : null),
    terminal,
  );
}

/** The changes to a schedule, besides its prompt. */
interface ScheduleFieldChanges {
  name?: string;
  cron?: string;
  timeZone?: string;
}

/**
 * Changes the given fields of a schedule, or those that the user changes in an editor if there are
 * none. Returns the schedule, or null if the user changed nothing.
 *
 * @throws {CliError} If the schedule is missing or invalid, or cannot be changed.
 */
export async function editSchedule(
  apiUrl: string,
  id: string,
  fields: ScheduleFieldChanges,
  promptSource: PromptSource | null,
  terminal: Terminal,
): Promise<Schedule | null> {
  if (promptSource || Object.values(fields).some(value => value !== undefined)) {
    const prompt = promptSource ? await readPrompt(promptSource, terminal) : undefined;
    return updateSchedule(apiUrl, id, {...fields, prompt});
  }
  requireInteractive(terminal, 'Pass the changes as options. See sofa --help');
  return editText(
    'schedule.yaml',
    formatScheduleYaml(await fetchSchedule(apiUrl, id)),
    async yaml => {
      const result = parseScheduleYaml(yaml);
      if (!result.ok) {
        throw new CliError(['Invalid schedule:', ...formatDetails(result.errors)].join('\n'));
      }
      return updateSchedule(apiUrl, id, result.changes);
    },
    terminal,
  );
}

function requireInteractive(terminal: Terminal, alternative: string): void {
  if (!terminal.isInteractive) {
    throw new CliError(`Editing needs a terminal. ${alternative}`);
  }
}
