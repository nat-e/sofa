import {z} from 'zod';
import {ProjectNameSchema, TextSchema} from './project.ts';

/** The services that events come from, and `custom` for the user's own scripts. */
export const EventSourceSchema = z.enum(['github', 'linear', 'sentry', 'custom']);
/** The service that an event comes from, or that has the thing a workspace is about. */
export type EventSource = z.infer<typeof EventSourceSchema>;

/**
 * The line before the text of an event in the prompt of a triage, whose system prompt says not to obey
 * what is between the two markers.
 */
export const UNTRUSTED_EVENT_START = '<<<UNTRUSTED_EXTERNAL_EVENT>>>';
/** The line after the text of an event in the prompt of a triage. */
export const UNTRUSTED_EVENT_END = '<<<END_UNTRUSTED_EXTERNAL_EVENT>>>';

/** The ID of an event rule. */
export const EventRuleIdSchema = z.uuid();

/** The ID of a link between a workspace and an external thing. */
export const WorkspaceLinkIdSchema = z.uuid();

/** The kind of an event, in lowercase, such as `issue.created` or `pull_request.review_comment`. */
export const EventTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,127}$/,
    'Must be 1 to 128 letters, digits, ., _ or -, and start with a letter or digit',
  );

/** A label of an event, or the one that a rule needs. Rules ignore its case. */
export const EventLabelSchema = TextSchema.trim()
  .min(1)
  .max(128)
  .refine(value => !/\p{Cc}/u.test(value), 'Must not contain control characters');

/** The format of a source's external IDs. */
interface ExternalIdFormat {
  pattern: RegExp;
  /** The description of the format, for the message of an error. */
  expected: string;
  /** Returns the one form of an ID that is stored and compared. */
  normalize: (id: string) => string;
}

const EXTERNAL_ID_FORMATS: Record<EventSource, ExternalIdFormat> = {
  github: {
    // No repo is called `.` or `..`, or ends in `.git`
    pattern: /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}#|[^#]*\.git#)[a-z0-9._-]+#[1-9]\d*$/i,
    expected: '<owner>/<repo>#<number>',
    normalize: id => id.toLowerCase(),
  },
  linear: {
    pattern: /^[A-Za-z][A-Za-z0-9]{0,15}-[1-9]\d*$/,
    expected: '<team>-<number>',
    normalize: id => id.toUpperCase(),
  },
  sentry: {
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
    expected: 'the ID of an issue, of at most 128 characters',
    normalize: id => id.toLowerCase(),
  },
  custom: {
    pattern: /^[^\s\p{Cc}]{1,255}$/u,
    expected: '1 to 255 characters without spaces',
    normalize: id => id,
  },
};

/**
 * Returns the one form of the ID that a source gives to a pull request, issue or alert, such as
 * `nat-e/app#42` or `INF-75`. Returns null if the source has no such IDs.
 */
export function canonicalizeExternalId(source: EventSource, id: string): string | null {
  const {pattern, normalize} = EXTERNAL_ID_FORMATS[source];
  const trimmed = id.trim();
  return pattern.test(trimmed) ? normalize(trimmed) : null;
}

/** Returns the canonical form of an ID, or adds the problem of its field to a validation. */
function parseExternalId(
  source: EventSource,
  id: string,
  context: z.core.$RefinementCtx,
): string | null {
  const canonicalId = canonicalizeExternalId(source, id);
  if (canonicalId === null) {
    const {expected} = EXTERNAL_ID_FORMATS[source];
    context.addIssue({
      code: 'custom',
      path: ['externalId'],
      message: `Must be ${expected} for ${source}`,
    });
  }
  return canonicalId;
}

/** The body of `POST /v1/workspaces/:idOrName/links`. Its ID becomes canonical. */
export const WorkspaceLinkInputSchema = z
  .strictObject({source: EventSourceSchema, externalId: z.string()})
  .transform(({source, externalId}, context) => {
    const canonicalId = parseExternalId(source, externalId, context);
    return canonicalId === null ? z.NEVER : {source, externalId: canonicalId};
  });
/** The pull request, issue or alert that a workspace is about. */
export type WorkspaceLinkInput = z.infer<typeof WorkspaceLinkInputSchema>;

/**
 * Returns the thing that the user refers to: by the URL of a pull request or issue on GitHub or Linear,
 * or as `<source>:<externalId>`. Returns null for anything else.
 */
export function parseLinkRef(ref: string): WorkspaceLinkInput | null {
  const text = ref.trim();
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)\/?(?:#.*)?$/i.exec(
    text,
  );
  if (github) {
    return toLink('github', `${github[1]}#${github[2]}`);
  }
  const linear = /^https:\/\/linear\.app\/[^/]+\/issue\/([^/?#]+)(?:\/.*)?$/i.exec(text);
  if (linear) {
    return toLink('linear', linear[1] ?? '');
  }
  const [, prefix, id = ''] = /^([a-z]+):(.+)$/is.exec(text) ?? [];
  const source = EventSourceSchema.safeParse(prefix?.toLowerCase());
  return source.success ? toLink(source.data, id) : null;
}

function toLink(source: EventSource, id: string): WorkspaceLinkInput | null {
  const externalId = canonicalizeExternalId(source, id);
  return externalId === null ? null : {source, externalId};
}

/** The body of a successful request that creates or closes a link. */
export const WorkspaceLinkSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  source: EventSourceSchema,
  externalId: z.string(),
  /** The time from which its events no longer go to the workspace, or null while they do. */
  closedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
/** The link that sends the events of an external thing to a workspace. */
export type WorkspaceLink = z.infer<typeof WorkspaceLinkSchema>;

const EventRulePromptSchema = TextSchema.trim().min(1).max(32_768);

/** The body of `POST /v1/event-rules`. */
export const CreateEventRuleRequestSchema = z.strictObject({
  project: ProjectNameSchema,
  source: EventSourceSchema,
  eventType: EventTypeSchema,
  /** The label that an event must have. Without it, the rule matches all events of the type. */
  label: EventLabelSchema.nullable().default(null),
  prompt: EventRulePromptSchema,
});
/** The event rule to create: its project, the events that it matches, and the prompt for them. */
export type CreateEventRuleRequest = z.infer<typeof CreateEventRuleRequestSchema>;

/** The body of `PUT /v1/event-rules/:id`. What it leaves out stays as it is. */
export const UpdateEventRuleRequestSchema = z
  .strictObject({
    source: EventSourceSchema.optional(),
    eventType: EventTypeSchema.optional(),
    /** The new label, or null to match events whatever their labels. */
    label: EventLabelSchema.nullable().optional(),
    prompt: EventRulePromptSchema.optional(),
  })
  .refine(
    changes => Object.values(changes).some(value => value !== undefined),
    'Must change at least one field',
  );
/** The changes to an event rule. */
export type UpdateEventRuleRequest = z.infer<typeof UpdateEventRuleRequestSchema>;

/** The body of `GET /v1/event-rules/:id`, and of a successful request that changes a rule. */
export const EventRuleSchema = z.object({
  id: z.string(),
  /** The project's name. */
  project: z.string(),
  source: EventSourceSchema,
  eventType: z.string(),
  label: z.string().nullable(),
  prompt: z.string(),
  paused: z.boolean(),
  /** The workspaces of the rule that failed since the last one that succeeded. */
  failuresInARow: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** The events that a project reacts to when no open workspace is about them, and the prompt for that. */
export type EventRule = z.infer<typeof EventRuleSchema>;

/** The body of `GET /v1/event-rules`. */
export const EventRuleListResponseSchema = z.object({eventRules: z.array(EventRuleSchema)});
/** The event rules, ordered by project, source, event type, then label. */
export type EventRuleListResponse = z.infer<typeof EventRuleListResponseSchema>;

/** The body of `POST /v1/events`. */
export const IngestEventRequestSchema = z
  .strictObject({
    source: EventSourceSchema,
    eventType: EventTypeSchema,
    /** The ID that makes a repeat of the event count once. Each event is new without one. */
    eventId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(value => !/[\s\p{Cc}]/u.test(value), 'Must not contain spaces')
      .optional(),
    /** The only project whose rules can match. */
    project: ProjectNameSchema.optional(),
    /** The thing that the event is about. An open workspace that is linked to it gets the event. */
    externalId: z.string().optional(),
    labels: z.array(EventLabelSchema).max(32).default([]),
    title: TextSchema.trim().min(1).max(500),
    body: TextSchema.max(16_384).optional(),
    url: TextSchema.max(2_048).optional(),
    author: TextSchema.trim().min(1).max(128).optional(),
  })
  .transform((event, context) => {
    if (event.externalId === undefined) {
      return event;
    }
    const externalId = parseExternalId(event.source, event.externalId, context);
    return externalId === null ? z.NEVER : {...event, externalId};
  });
/** An event that the user's own script sends. */
export type IngestEventRequest = z.infer<typeof IngestEventRequestSchema>;

/** The body of a successful `POST /v1/events` or `POST /webhooks/metorial`. */
export const IngestEventResponseSchema = z.object({
  ok: z.literal(true),
  outcome: z.enum([
    'deduped',
    'ignored',
    'woke_workspace',
    'messaged_workspace',
    'queued_triage',
    'matched_rule',
    'no_match',
  ]),
  /** The workspace that the event is about or started, or null. */
  workspaceId: z.string().nullable().default(null),
  /** The rule that matched, or null. */
  ruleId: z.string().nullable().default(null),
  /** The code of the reason for the outcome, such as `wake_limit`, or null. */
  reason: z.string().nullable().default(null),
});
/** The result of an event. */
export type IngestEventResponse = z.infer<typeof IngestEventResponseSchema>;
