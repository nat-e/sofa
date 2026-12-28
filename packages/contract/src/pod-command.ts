import {z} from 'zod';
import {BuildIdSchema} from './build.ts';
import {RepoNameSchema} from './project.ts';

/** The most characters of an error in a `PodCommandResult`. */
export const MAX_COMMAND_ERROR_LENGTH = 500;

/** The body of `GET /internal/commands`, when there is a command for the workspace's pod. */
export const PodCommandSchema = z.object({
  id: z.uuid(),
  /** Sends the files of a repo to `POST /internal/builds/:id/source`. */
  type: z.literal('send-source'),
  buildId: BuildIdSchema,
  repo: RepoNameSchema,
});
/** The work that the control plane asks of a workspace's pod. */
export type PodCommand = z.infer<typeof PodCommandSchema>;

/** The body of `POST /internal/commands/:id/result`, which a workspace's pod sends. */
export const PodCommandResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ok: z.literal(true)}),
  z.strictObject({
    ok: z.literal(false),
    error: z.string().trim().min(1).max(MAX_COMMAND_ERROR_LENGTH),
  }),
]);
/** The success of a `PodCommand`, or the reason it failed. */
export type PodCommandResult = z.infer<typeof PodCommandResultSchema>;
