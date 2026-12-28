import {z} from 'zod';
import {WorkspaceKindSchema} from './workspace.ts';

/** The kinds of things that need the user. */
export const InboxItemKindSchema = z.enum([
  'provider_login',
  'workspace_waiting',
  'workspace_failed',
  'workspace_proposed',
  'prepare_failed',
  'schedule_paused',
  'rule_paused',
]);
/** The reason why something needs the user. */
export type InboxItemKind = z.infer<typeof InboxItemKindSchema>;

/** An item of `GET /v1/inbox`. */
export const InboxItemSchema = z.object({
  kind: InboxItemKindSchema,
  /** The UUID of the workspace, project, schedule, rule or user of GitHub, or the provider's name. */
  id: z.string(),
  /** The name of the workspace, project, schedule, rule or provider, which can also be `github`. */
  name: z.string(),
  /** The project's name, or null if the item belongs to none, such as a provider's login. */
  project: z.string().nullable(),
  /** The kind of the workspace, or null if the item is something else. */
  workspaceKind: WorkspaceKindSchema.nullable(),
  /** A short line of context, such as a question or an error. Never part of a phone alert. */
  detail: z.string().nullable(),
  /** The best known time at which the item started to need the user. */
  since: z.iso.datetime(),
});
/** Something that needs the user, until they deal with its cause. */
export type InboxItem = z.infer<typeof InboxItemSchema>;

/** The body of `GET /v1/inbox`. */
export const InboxResponseSchema = z.object({items: z.array(InboxItemSchema)});
/** Everything that needs the user now, most urgent first. */
export type InboxResponse = z.infer<typeof InboxResponseSchema>;
