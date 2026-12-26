import {z} from 'zod';

/** The model subscriptions, by the names that Pi's `auth.json` gives them. */
export const ProviderIdSchema = z.enum(['anthropic', 'openai', 'google']);
/** A model subscription. */
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/** The states of a subscription's login. */
export const ProviderStatusStateSchema = z.enum([
  'ready',
  // About to be refreshed, or expired because the provider does not answer
  'expiring',
  'needs_login',
  'not_configured',
]);
/** The state of a subscription's login. */
export type ProviderStatusState = z.infer<typeof ProviderStatusStateSchema>;

/** A subscription in the answers of `/v1/providers`, which never have its tokens. */
export const ProviderStatusSchema = z.object({
  provider: ProviderIdSchema,
  status: ProviderStatusStateSchema,
  /** When the access token expires, or null without a login. */
  expiresAt: z.iso.datetime().nullable(),
  /** The short reason why the last refresh failed. */
  lastError: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
/** The login of a subscription, without its tokens. */
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

/** The body of `GET /v1/providers`. */
export const ProviderListResponseSchema = z.object({providers: z.array(ProviderStatusSchema)});
/** All the subscriptions, those without a login included. */
export type ProviderListResponse = z.infer<typeof ProviderListResponseSchema>;

/** The body of `PUT /v1/providers/:provider`. */
export const UpsertProviderCredentialsRequestSchema = z.strictObject({
  access: z.string().min(1).max(16_384),
  refresh: z.string().min(1).max(16_384),
  /** When the access token expires, with a margin already taken off. */
  expiresAt: z.iso.datetime(),
  /** The client that `openai` issued for this login. */
  clientId: z.string().min(1).max(512).optional(),
  /** The rights that `openai` gave. */
  scopes: z.array(z.string().min(1).max(256)).max(64).optional(),
  /** The Google Cloud projects of `google`: `<projectId>` or `<projectId>|<managedProjectId>`. */
  projectSegments: z.string().max(1024).optional(),
});
/** The result of a login, which only the control plane keeps. */
export type UpsertProviderCredentialsRequest = z.infer<
  typeof UpsertProviderCredentialsRequestSchema
>;

/** An entry of Pi's `auth.json`, as the control plane gives it to a workspace's pod. */
export const PodProviderCredentialSchema = z.object({
  type: z.literal('oauth'),
  access: z.string().min(1),
  /** The place of the refresh token, never with one: empty, or the projects of `google` after a `|`. */
  refresh: z.string(),
  /** When the access token expires, in milliseconds since 1970. */
  expires: z.number().int().positive(),
  clientId: z.string().optional(),
  scopes: z.array(z.string()).optional(),
});
/** The access to a subscription that a workspace's pod gets. */
export type PodProviderCredential = z.infer<typeof PodProviderCredentialSchema>;

/** The body of `GET /internal/provider-tokens`. */
export const PodProviderTokensResponseSchema = z.object({
  providers: z.partialRecord(ProviderIdSchema, PodProviderCredentialSchema),
});
/** The subscriptions that a workspace's pod can use now. */
export type PodProviderTokensResponse = z.infer<typeof PodProviderTokensResponseSchema>;
