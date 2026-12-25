import {z} from 'zod';
import {WorkspaceIdSchema, WorkspaceNameSchema} from './workspace.ts';

const TabCountSchema = z.number().int().nonnegative();

/** The outcome of a sync in each part of a workspace. */
const SyncOutcomeSchema = z.object({
  /** Whether the dotfiles were applied. They are `skipped` when Sofa has no dotfiles repo. */
  chezmoi: z.enum(['applied', 'skipped']),
  /** The outcome for tmux, `skipped` when it does not run or has no config. */
  tmux: z.enum(['reloaded', 'skipped', 'error']),
  tmuxError: z.string().nullable(),
  /** The number of Pi tabs that reload now, that will once they are idle, and that did not answer. */
  piTabs: z.object({
    reloaded: TabCountSchema,
    deferred: TabCountSchema,
    timedOut: TabCountSchema,
  }),
});

/** The body of `POST /v1/workspaces/:idOrName/sync`. */
export const WorkspaceSyncResponseSchema = SyncOutcomeSchema.extend({
  workspaceId: WorkspaceIdSchema,
  name: WorkspaceNameSchema,
});
/** The outcome of applying the latest dotfiles to a running workspace. */
export type WorkspaceSyncResponse = z.infer<typeof WorkspaceSyncResponseSchema>;

/** The body of `GET /internal/commands`, when there is a command for the workspace's pod. */
export const PodCommandSchema = z.discriminatedUnion('type', [
  z.object({id: z.uuid(), type: z.literal('sync')}),
]);
/** The work that the control plane asks of a workspace's pod. */
export type PodCommand = z.infer<typeof PodCommandSchema>;

/** The body of `POST /internal/commands/:id/result`, which a workspace's pod sends. */
export const PodCommandResultSchema = z.discriminatedUnion('ok', [
  SyncOutcomeSchema.extend({
    ok: z.literal(true),
    tmuxError: z.string().trim().max(500).nullable(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().trim().min(1).max(500),
  }),
]);
/** The outcome of a `PodCommand`, or the reason it failed. */
export type PodCommandResult = z.infer<typeof PodCommandResultSchema>;
