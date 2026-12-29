import {z} from 'zod';

/** The states of the preparation of a project's copy. */
export const PrepareStateSchema = z.enum(['idle', 'queued', 'running']);
/** The state of a project's next prepared copy: being made, waiting for its turn, or neither. */
export type PrepareState = z.infer<typeof PrepareStateSchema>;

/** The body of `POST /v1/projects/:name/prepare`, which can also be empty. */
export const PrepareProjectRequestSchema = z.strictObject({
  /** Whether to start from nothing, instead of from the previous copy. */
  fresh: z.boolean().default(false),
});
/** The way to prepare a project's copy. */
export type PrepareProjectRequest = z.infer<typeof PrepareProjectRequestSchema>;
