import {z} from 'zod';

/** The kinds of things that need the user. */
export const InboxItemKindSchema = z.enum([
  'provider_login',
  'workspace_waiting',
  'workspace_failed',
  'prepare_failed',
]);
/** The reason why something needs the user. */
export type InboxItemKind = z.infer<typeof InboxItemKindSchema>;

/** An item of `GET /v1/inbox`. */
export const InboxItemSchema = z.object({
  kind: InboxItemKindSchema,
  /** The ID, which no other item has, such as a workspace's or project's UUID, or a provider's name. */
  id: z.string(),
  /**
   * The name of the workspace, project or provider, which can also be `github` or `metorial <project>`.
   */
  name: z.string(),
  /** The project's name, or null if the item belongs to none, such as a provider's login. */
  project: z.string().nullable(),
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
