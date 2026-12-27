import {z} from 'zod';
import {BuildIdSchema} from './build.ts';
import {RepoNameSchema} from './project.ts';
import {WorkspaceIdSchema, WorkspaceNameSchema} from './workspace.ts';

/** The most characters of an error in a `PodCommandResult`. */
export const MAX_COMMAND_ERROR_LENGTH = 500;

const TabCountSchema = z.number().int().nonnegative();

const TabReloadsSchema = z.object({
  reloaded: TabCountSchema,
  /** The number of tabs that reload once they are idle. */
  deferred: TabCountSchema,
  /** The number of tabs that did not answer. */
  timedOut: TabCountSchema,
});
/** The number of Pi tabs by their answer to a request to reload. */
export type TabReloads = z.infer<typeof TabReloadsSchema>;

/** The outcome of a sync in each part of a workspace. */
const SyncOutcomeSchema = z.object({
  /** The outcome for the dotfiles, `skipped` when Sofa has no dotfiles repo. */
  chezmoi: z.enum(['applied', 'skipped']),
  /** The outcome for tmux, `skipped` when it does not run or has no config. */
  tmux: z.enum(['reloaded', 'skipped', 'error']),
  tmuxError: z.string().nullable(),
  piTabs: TabReloadsSchema,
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
  // Sends the files of a repo to `POST /internal/builds/:id/source`.
  z.object({
    id: z.uuid(),
    type: z.literal('send-source'),
    buildId: BuildIdSchema,
    repo: RepoNameSchema,
  }),
]);
/** The work that the control plane asks of a workspace's pod. */
export type PodCommand = z.infer<typeof PodCommandSchema>;

const FailedCommandSchema = z.strictObject({
  ok: z.literal(false),
  error: z.string().trim().min(1).max(MAX_COMMAND_ERROR_LENGTH),
});

/** The result of a `sync`, which a workspace's pod sends. */
export const SyncCommandResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ...SyncOutcomeSchema.shape,
    ok: z.literal(true),
    tmuxError: z.string().trim().max(MAX_COMMAND_ERROR_LENGTH).nullable(),
    piTabs: z.strictObject(TabReloadsSchema.shape),
  }),
  FailedCommandSchema,
]);
/** The outcome of a `sync`, or the reason it failed. */
export type SyncCommandResult = z.infer<typeof SyncCommandResultSchema>;

/** The result of a `send-source`, which a workspace's pod sends. */
export const SendSourceCommandResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ok: z.literal(true), source: z.literal('sent')}),
  FailedCommandSchema,
]);
/** Whether a pod has sent the files of a build, or the reason it failed. */
export type SendSourceCommandResult = z.infer<typeof SendSourceCommandResultSchema>;

/** The body of `POST /internal/commands/:id/result`, which a workspace's pod sends. */
export const PodCommandResultSchema = z.union([
  SyncCommandResultSchema,
  SendSourceCommandResultSchema,
]);
/** The outcome of a `PodCommand`, or the reason it failed. */
export type PodCommandResult = z.infer<typeof PodCommandResultSchema>;
