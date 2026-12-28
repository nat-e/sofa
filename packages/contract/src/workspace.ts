import {z} from 'zod';
import {WorkspaceLinkInputSchema, WorkspaceLinkSchema} from './events.ts';
import {
  MAX_JOB_FAILURE_REASON_LENGTH,
  MAX_LAST_OUTPUT_LENGTH,
  MAX_WAITING_FOR_LENGTH,
} from './limits.ts';
import {ProjectNameSchema, TextSchema} from './project.ts';
import {UserSchema} from './settings.ts';

/** The kinds of workspaces. */
export const WorkspaceKindSchema = z.enum(['task', 'desk', 'triage', 'job']);
/** The purpose of a workspace: a task, a project's desk, the triage of an event or a scheduled job. */
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>;

/** The kind of a workspace that works without the user, for a limited time. */
export type AutonomousKind = 'job' | 'triage';

/**
 * Returns whether workspaces of this kind work without the user. Such a workspace runs once and ends by
 * itself: it never falls asleep, and nobody connects to it.
 */
export function isAutonomousKind(kind: WorkspaceKind): kind is AutonomousKind {
  return kind === 'job' || kind === 'triage';
}

/** The states of a workspace. */
export const WorkspaceStateSchema = z.enum([
  'queued',
  'proposed',
  'starting',
  'running',
  'sleeping',
  'asleep',
  'failed',
  'archived',
]);
/** The state of a workspace. `starting`, `running` and `sleeping` ones have a pod. */
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;

/** The states of Pi in a workspace. */
export const AgentStateSchema = z.enum([
  'idle',
  'working',
  'background',
  'waiting',
  'done',
  'error',
]);
/** The state of Pi in a workspace: that of its most urgent tab. */
export type AgentState = z.infer<typeof AgentStateSchema>;

/** The name of a workspace, unique among all workspaces, removed ones included. */
export const WorkspaceNameSchema = z
  .string()
  // Leaves room for "-" and a 32-character token in a DNS label
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/,
    'Must be 1 to 30 lowercase letters, digits or -, and start and end with a letter or digit',
  );

/** The ID of a workspace, which no name looks like. */
export const WorkspaceIdSchema = z.uuid();

/** The name or ID of a workspace, as the API's paths and the CLI accept it. */
export const WorkspaceRefSchema = z.union([WorkspaceNameSchema, WorkspaceIdSchema]);

const NewWorkspaceLinksSchema = z
  .array(WorkspaceLinkInputSchema)
  .max(16)
  .superRefine((links, context) => {
    const seenRefs = new Set<string>();
    for (const [index, {source, externalId}] of links.entries()) {
      const ref = `${source}:${externalId}`;
      if (seenRefs.has(ref)) {
        context.addIssue({code: 'custom', path: [index], message: `Duplicate link ${ref}`});
      }
      seenRefs.add(ref);
    }
  });

/** The body of `POST /v1/workspaces`. The API derives the name from the prompt when missing. */
export const CreateWorkspaceRequestSchema = z.strictObject({
  project: ProjectNameSchema,
  name: WorkspaceNameSchema.optional(),
  prompt: TextSchema.trim().min(1).max(32_768).optional(),
  /** The pull requests, issues and alerts that it is about, whose events then go to it. */
  links: NewWorkspaceLinksSchema.optional(),
});
/** The workspace to create: its project, and its first message to Pi. */
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

/** A repo of a workspace, and the branch it works on there. */
export const WorkspaceBranchSchema = z.object({repo: z.string(), branch: z.string()});
/** The branch a workspace works on in one of its repos. */
export type WorkspaceBranch = z.infer<typeof WorkspaceBranchSchema>;

/** The body of `GET /v1/workspaces/:idOrName`, and of a successful `POST` or `DELETE`. */
export const WorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The project's name. */
  project: z.string(),
  /** The one who started or approved it, or null if Sofa itself did. */
  user: UserSchema.nullable(),
  kind: WorkspaceKindSchema,
  state: WorkspaceStateSchema,
  agentState: AgentStateSchema,
  /** The question Pi waits for an answer to, when it has a title. */
  waitingFor: z.string().nullable(),
  prompt: z.string().nullable(),
  /** The line that says what a proposed workspace is for, or null if nothing proposed it. */
  proposalSummary: z.string().nullable().default(null),
  failureReason: z.string().nullable(),
  /** The branches, in the order of the project's repos. */
  branches: z.array(WorkspaceBranchSchema),
  /** The ID of the schedule that started it, or null if there is none or it was deleted. */
  scheduleId: z.string().nullable().default(null),
  /** The ID of the event rule that started it, or null if there is none or it was deleted. */
  eventRuleId: z.string().nullable().default(null),
  /** The open links to what it is about, oldest first. */
  links: z.array(WorkspaceLinkSchema).default([]),
  /** The time at which it failed or was removed, or null while it can still run. */
  endedAt: z.iso.datetime().nullable().default(null),
  /** The times that events woke it since the user last used it. */
  autoWakesInARow: z.number().int().default(0),
  /** The time from which events no longer wake it, or null while they can. */
  autoWakeLimitedAt: z.iso.datetime().nullable().default(null),
  lastActiveAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A remote working environment of a project. */
export type Workspace = z.infer<typeof WorkspaceSchema>;

/** The body of `GET /v1/workspaces`. */
export const WorkspaceListResponseSchema = z.object({workspaces: z.array(WorkspaceSchema)});
/** The workspaces, newest first. */
export type WorkspaceListResponse = z.infer<typeof WorkspaceListResponseSchema>;

/** An Ed25519 public key as OpenSSH writes it, without a comment. */
export const SshEd25519PublicKeySchema = z
  .string()
  // The first characters encode the type of the key and its length
  .regex(
    /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z0-9+/]{44}$/,
    'Must be an OpenSSH Ed25519 public key without a comment',
  );

/** The body of `GET /v1/workspaces/:idOrName/connect`. */
export const WorkspaceConnectResponseSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  name: WorkspaceNameSchema,
  state: z.literal('running'),
  podIp: z.union([z.ipv4(), z.ipv6()]),
  sshPort: z.number().int().min(1).max(65_535),
  /** The only host key to accept from the pod. */
  sshHostPublicKey: SshEd25519PublicKeySchema,
});
/** The address and host key of a running workspace's SSH server, which only the gateway reaches. */
export type WorkspaceConnectResponse = z.infer<typeof WorkspaceConnectResponseSchema>;

/** A preview of a workspace, and the address at which any browser opens it. */
export const PreviewUrlSchema = z.object({
  name: z.string(),
  port: z.number().int(),
  /** A secret, as it has the workspace's preview token. */
  url: z.string(),
});
/** The address of a workspace's preview, which is all a browser needs to open it. */
export type PreviewUrl = z.infer<typeof PreviewUrlSchema>;

/** The body of `GET /v1/workspaces/:idOrName/urls`. */
export const WorkspaceUrlsResponseSchema = z.object({
  workspaceId: z.string(),
  name: z.string(),
  state: WorkspaceStateSchema,
  previews: z.array(PreviewUrlSchema),
});
/** The previews of a workspace, ordered by name. They only open while it is `running`. */
export type WorkspaceUrlsResponse = z.infer<typeof WorkspaceUrlsResponseSchema>;

/** The end of a scheduled job or a triage. */
export const JobResultSchema = z.discriminatedUnion('status', [
  z.object({status: z.literal('succeeded')}),
  z.object({
    status: z.literal('failed'),
    reason: TextSchema.trim().min(1).max(MAX_JOB_FAILURE_REASON_LENGTH),
  }),
]);
/** The success of a job or a triage, or the reason why it failed. */
export type JobResult = z.infer<typeof JobResultSchema>;

/** The body of `POST /internal/report`, which a workspace's pod sends. */
export const WorkspaceReportSchema = z.strictObject({
  /** Whether the pod finished setting itself up. */
  ready: z.boolean().optional(),
  agentState: AgentStateSchema,
  waitingFor: z
    .string()
    .trim()
    .min(1)
    .max(MAX_WAITING_FOR_LENGTH)
    // Terminals show the question, and would obey its escape sequences
    .refine(value => !/\p{Cc}/u.test(value), 'Must not contain control characters')
    .nullable()
    .optional(),
  /** Whether Pi is at work, which keeps the workspace active. */
  activity: z.boolean().optional(),
  /** Whether the user pressed a key since the last report, which also keeps the workspace active. */
  userActivity: z.boolean().optional(),
  /** The start of Pi's last answer, only when it is new. */
  lastOutput: TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional(),
  /** The host key of the pod's SSH server, new each time the pod starts. */
  sshHostPublicKey: SshEd25519PublicKeySchema.optional(),
  /** The end of the work, in the last report. Only a workspace of the kind `job` or `triage` has one. */
  jobResult: JobResultSchema.optional(),
});
/** The state of a workspace, as its pod reports it. */
export type WorkspaceReport = z.infer<typeof WorkspaceReportSchema>;

/** The body of `POST /v1/workspaces/:idOrName/messages`. */
export const CreateWorkspaceMessageRequestSchema = z.strictObject({
  text: TextSchema.trim().min(1).max(32_768),
});
/** The message to send to Pi, in the first tab of a workspace. */
export type CreateWorkspaceMessageRequest = z.infer<typeof CreateWorkspaceMessageRequestSchema>;

/** The ID of a message to a workspace. */
export const WorkspaceMessageIdSchema = z.uuid();

/** The body of a successful `POST /v1/workspaces/:idOrName/messages`. */
export const WorkspaceMessageSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  text: z.string(),
  /** The time at which Pi got it, or null while it waits. */
  deliveredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
/** A message to Pi, which waits until its workspace runs. */
export type WorkspaceMessage = z.infer<typeof WorkspaceMessageSchema>;

/** The body of `GET /internal/messages`. */
export const WorkspaceMessageListResponseSchema = z.object({
  messages: z.array(WorkspaceMessageSchema),
});
/** The messages that wait for a workspace's Pi, oldest first. */
export type WorkspaceMessageListResponse = z.infer<typeof WorkspaceMessageListResponseSchema>;
