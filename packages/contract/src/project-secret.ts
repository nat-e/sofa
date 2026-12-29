import {z} from 'zod';
import {TextSchema} from './project.ts';

/** The body of `PUT /v1/projects/:name/secrets/:secret`. */
export const SetProjectSecretRequestSchema = z.strictObject({
  value: TextSchema.min(1, 'Must not be empty'),
});
/** The value of a secret, which no answer ever has. */
export type SetProjectSecretRequest = z.infer<typeof SetProjectSecretRequestSchema>;

/** A secret in the answers of `/v1/projects/:name/secrets`. */
export const ProjectSecretSchema = z.object({
  /** The name of the variable that has its value in the project's workspaces and prepares. */
  name: z.string(),
  updatedAt: z.iso.datetime(),
});
/** A secret of a project, without its value. */
export type ProjectSecret = z.infer<typeof ProjectSecretSchema>;

/** The body of `GET /v1/projects/:name/secrets`. */
export const ProjectSecretListResponseSchema = z.object({secrets: z.array(ProjectSecretSchema)});
/** The secrets of a project, ordered by name. */
export type ProjectSecretListResponse = z.infer<typeof ProjectSecretListResponseSchema>;
