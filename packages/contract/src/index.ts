import {z} from 'zod';

/** The request header that carries the CLI's version. */
export const API_VERSION_HEADER = 'x-sofa-cli-version';

/** The oldest CLI version the API accepts. */
export const MIN_CLI_VERSION = '0.1.0';

/** The body of `GET /healthz` and `GET /readyz`. */
export const HealthResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    database: z.literal('ok').optional(),
  }),
  z.object({
    ok: z.literal(false),
    database: z.literal('error'),
  }),
]);
/** The answer to a health probe. */
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** The body of `GET /v1/status`. */
export const StatusResponseSchema = z.object({
  version: z.string(),
  minCliVersion: z.string(),
  database: z.literal('ok'),
  paused: z.boolean(),
  maxLargeWorkspaces: z.number().int().positive(),
});
/** The control plane's version, settings and database state. */
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

/** The body of every error response. `code` is any string, so older CLIs accept new codes. */
export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    minVersion: z.string().optional(),
  }),
});
/** The error a failed request answers with. */
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
