import {z} from 'zod';
import {ProjectNameSchema, TextSchema} from './project.ts';

/** The ID of a schedule. */
export const ScheduleIdSchema = z.uuid();

/** The name of a schedule, unique in its project. */
export const ScheduleNameSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    'Must be 1 to 63 lowercase letters, digits or -, and start and end with a letter or digit',
  );

/** A field of a cron expression, with the lowest and highest number it can have. */
interface CronField {
  name: string;
  min: number;
  max: number;
}

/** The fields of a cron expression, in order. In the last one, both 0 and 7 are Sunday. */
const CRON_FIELDS: readonly CronField[] = [
  {name: 'minute', min: 0, max: 59},
  {name: 'hour', min: 0, max: 23},
  {name: 'day of month', min: 1, max: 31},
  {name: 'month', min: 1, max: 12},
  {name: 'day of week', min: 0, max: 7},
];

/** The most days that each month can have, from January. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** An item of a field's list: `*`, a number or a range. Only a number cannot have a step. */
const CRON_ITEM_PATTERN =
  /^(?:(?<number>\d{1,2})|(?:\*|(?<from>\d{1,2})-(?<to>\d{1,2}))(?:\/(?<step>\d{1,2}))?)$/;

/** Returns the numbers that a field of a cron expression matches, or null if it is not valid. */
function parseCronField(text: string, {min, max}: CronField): Set<number> | null {
  const numbers = new Set<number>();
  for (const item of text.split(',')) {
    const groups = CRON_ITEM_PATTERN.exec(item)?.groups;
    if (!groups) {
      return null;
    }
    const {number, from = number ?? min, to = number ?? max, step = 1} = groups;
    const [first, last, increment] = [Number(from), Number(to), Number(step)];
    if (first < min || last > max || first > last || increment < 1 || increment > max) {
      return null;
    }
    for (let value = first; value <= last; value += increment) {
      numbers.add(value);
    }
  }
  return numbers;
}

/** Returns why a cron expression with single spaces is not valid, or null if it is. */
function findCronProblem(cron: string): string | null {
  const texts = cron.split(' ');
  if (texts.length !== CRON_FIELDS.length) {
    return 'Must have 5 fields: minute, hour, day of month, month and day of week';
  }
  const fields: Array<Set<number>> = [];
  for (const [index, field] of CRON_FIELDS.entries()) {
    const text = texts[index] ?? '';
    const numbers = parseCronField(text, field);
    if (!numbers) {
      return `Invalid ${field.name} "${text}": it must be *, or numbers from ${field.min} to ${field.max}, such as 1,2, 1-5 or */2`;
    }
    fields.push(numbers);
  }

  // With a day of week too, either one is enough
  const [, , days = new Set(), months = new Set()] = fields;
  const canMatch =
    texts.at(-1) !== '*' ||
    [...months].some(month => Math.min(...days) <= (MONTH_DAYS[month - 1] ?? 0));
  return canMatch ? null : 'Must match a date that exists';
}

/** A cron expression with 5 numeric fields, such as `0 9 * * 1-5`. Its spaces become single ones. */
export const CronExpressionSchema = z
  .string()
  .overwrite(value => value.trim().replaceAll(/\s+/g, ' '))
  .superRefine((value, context) => {
    const message = findCronProblem(value);
    if (message !== null) {
      context.addIssue({code: 'custom', message});
    }
  });

function isTimeZone(value: string): boolean {
  // Some engines also accept offsets, such as +01:00
  if (!/^[a-z]/i.test(value)) {
    return false;
  }
  try {
    Intl.DateTimeFormat('en', {timeZone: value});
    return true;
  } catch {
    return false;
  }
}

/** The IANA name of a time zone. */
export const TimeZoneSchema = z
  .string()
  .max(64, 'Must be at most 64 characters')
  .refine(isTimeZone, 'Must be an IANA time zone, such as Europe/Paris');

const SchedulePromptSchema = TextSchema.trim().min(1).max(32_768);

/** The body of `POST /v1/schedules`. */
export const CreateScheduleRequestSchema = z.strictObject({
  project: ProjectNameSchema,
  name: ScheduleNameSchema,
  cron: CronExpressionSchema,
  timeZone: TimeZoneSchema.default('UTC'),
  prompt: SchedulePromptSchema,
});
/** The schedule to create: its project, its times, and the prompt of its jobs. */
export type CreateScheduleRequest = z.infer<typeof CreateScheduleRequestSchema>;

/** The body of `PUT /v1/schedules/:id`. What it leaves out stays as it is. */
export const UpdateScheduleRequestSchema = z
  .strictObject({
    name: ScheduleNameSchema.optional(),
    cron: CronExpressionSchema.optional(),
    timeZone: TimeZoneSchema.optional(),
    prompt: SchedulePromptSchema.optional(),
  })
  .refine(
    changes => Object.values(changes).some(value => value !== undefined),
    'Must change at least one field',
  );
/** The changes to a schedule. */
export type UpdateScheduleRequest = z.infer<typeof UpdateScheduleRequestSchema>;

/** The body of `GET /v1/schedules/:id`, and of a successful request that changes a schedule. */
export const ScheduleSchema = z.object({
  id: z.string(),
  /** The project's name. */
  project: z.string(),
  name: z.string(),
  cron: z.string(),
  timeZone: z.string(),
  prompt: z.string(),
  paused: z.boolean(),
  /** The jobs that failed since the last one that succeeded. */
  failuresInARow: z.number().int(),
  /** The time at which its last job was created, or null if it never had one. */
  lastRunAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A prompt that a project runs regularly, each time in a workspace of its own. */
export type Schedule = z.infer<typeof ScheduleSchema>;

/** The body of `GET /v1/schedules`. */
export const ScheduleListResponseSchema = z.object({schedules: z.array(ScheduleSchema)});
/** The schedules, ordered by project, then by name. */
export type ScheduleListResponse = z.infer<typeof ScheduleListResponseSchema>;
