import {z} from 'zod';
import {WorkspaceLinkInputSchema, WorkspaceLinkSchema} from './events.ts';
import {MAX_LAST_OUTPUT_LENGTH, MAX_WAITING_FOR_LENGTH} from './limits.ts';
import {ProjectNameSchema, TextSchema} from './project.ts';
import {UserSchema} from './settings.ts';

/** The states of a workspace. */
export const WorkspaceStateSchema = z.enum([
  'queued',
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

/**
 * The body of `POST /v1/workspaces`. Without a name, the API derives one from the prompt, which agents and
 * older CLIs send, or else from the project.
 */
export const CreateWorkspaceRequestSchema = z.strictObject({
  project: ProjectNameSchema,
  name: WorkspaceNameSchema.optional(),
  prompt: TextSchema.trim().min(1).max(32_768).optional(),
  /** The pull requests, issues and alerts that it is about, whose events then go to it. */
  links: NewWorkspaceLinksSchema.optional(),
});
/** The workspace to create: its project, its name, its first message to Pi, and what it is about. */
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
  /** The one who started it, or whose schedule or event rule did. */
  user: UserSchema,
  state: WorkspaceStateSchema,
  /** Whether it is queued, and only starts once its user has signed in to the Metorial of its project. */
  waitsForLogin: z.boolean().default(false),
  agentState: AgentStateSchema,
  /** The question Pi waits for an answer to, when it has a title. */
  waitingFor: z.string().nullable(),
  failureReason: z.string().nullable(),
  /** The branches, in the order of the project's repos. */
  branches: z.array(WorkspaceBranchSchema),
  /** The open links to what it is about, oldest first. */
  links: z.array(WorkspaceLinkSchema).default([]),
  lastActiveAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A remote working environment of a project. */
export type Workspace = z.infer<typeof WorkspaceSchema>;

/** Returns the state of a workspace for people, with what its user must do for it to start. */
export function formatWorkspaceState({state, waitsForLogin}: Workspace): string {
  return waitsForLogin ? `${state} (sign in to Metorial)` : state;
}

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
  /** Whether Pi is at work, or the user pressed a key since the last report. Keeps the workspace active. */
  activity: z.boolean().optional(),
  /** The start of Pi's last answer, only when it is new. */
  lastOutput: TextSchema.trim().min(1).max(MAX_LAST_OUTPUT_LENGTH).optional(),
  /** The host key of the pod's SSH server, new each time the pod starts. */
  sshHostPublicKey: SshEd25519PublicKeySchema.optional(),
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
