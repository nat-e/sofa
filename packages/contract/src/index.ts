import {z} from 'zod';

export {
  BuildIdSchema,
  type BuildLogAnswer,
  BuildLogAnswerSchema,
  type BuildLogPart,
  BuildLogPartSchema,
  type BuildResult,
  BuildResultSchema,
  type KeptOnMac,
  KeptOnMacSchema,
  MAX_BUILD_ERROR_LENGTH,
  MAX_BUILD_LOG_OFFSET,
  MAX_BUILD_LOG_PART_LENGTH,
  MAX_BUILD_SOURCE_BYTES,
  type MacBuild,
  MacBuildSchema,
  type MacCpu,
  MacCpuSchema,
  type PhonePlatform,
} from './build.ts';
export {
  type ErrorEnvelope,
  ErrorEnvelopeSchema,
  type ValidationDetail,
  ValidationDetailSchema,
  validationDetails,
} from './error.ts';
export {
  formatEventRuleYaml,
  type ParseEventRuleResult,
  parseEventRuleYaml,
} from './event-rule-yaml.ts';
export {
  type CreateEventRuleRequest,
  CreateEventRuleRequestSchema,
  canonicalizeExternalId,
  EventLabelSchema,
  type EventRule,
  EventRuleIdSchema,
  type EventRuleListResponse,
  EventRuleListResponseSchema,
  EventRuleSchema,
  type EventSource,
  EventSourceSchema,
  EventTypeSchema,
  type IngestEventRequest,
  IngestEventRequestSchema,
  type IngestEventResponse,
  IngestEventResponseSchema,
  parseLinkRef,
  type UpdateEventRuleRequest,
  UpdateEventRuleRequestSchema,
  type WorkspaceLink,
  WorkspaceLinkIdSchema,
  type WorkspaceLinkInput,
  WorkspaceLinkInputSchema,
  WorkspaceLinkSchema,
} from './events.ts';
export {
  type GitCredentialRequest,
  GitCredentialRequestSchema,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
} from './git-credential.ts';
export {
  type GitHubLoginResponse,
  GitHubLoginResponseSchema,
  type SaveGitHubLoginRequest,
  SaveGitHubLoginRequestSchema,
} from './github-login.ts';
export {
  type InboxItem,
  type InboxItemKind,
  InboxItemKindSchema,
  InboxItemSchema,
  type InboxResponse,
  InboxResponseSchema,
} from './inbox.ts';
export {
  type LoginListResponse,
  LoginListResponseSchema,
  type LoginStatus,
  LoginStatusSchema,
} from './login.ts';
export {
  PHONE_TOOLS,
  type ScrollDirection,
} from './phone-tools.ts';
export {
  MAX_COMMAND_ERROR_LENGTH,
  type PodCommand,
  type PodCommandResult,
  PodCommandResultSchema,
  PodCommandSchema,
} from './pod-command.ts';
export {
  type PrepareConfig,
  PrepareConfigSchema,
  type WorkspaceConfig,
  WorkspaceConfigSchema,
} from './pod-config.ts';
export {
  type PrepareProjectRequest,
  PrepareProjectRequestSchema,
  type PrepareState,
  PrepareStateSchema,
} from './prepare.ts';
export {
  isAllowedPreviewPort,
  type ParseProjectResult,
  type Preview,
  PreviewNameSchema,
  PreviewSchema,
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  type ProjectListResponse,
  ProjectListResponseSchema,
  ProjectNameSchema,
  ProjectSchema,
  type ProjectSummary,
  ProjectSummarySchema,
  parseProjectConfig,
  type RepoAccess,
  RepoAccessSchema,
  RepoNameSchema,
  VariableNameSchema,
  WORKSPACE_SSH_PORT,
} from './project.ts';
export {
  type ProjectSecret,
  type ProjectSecretListResponse,
  ProjectSecretListResponseSchema,
  ProjectSecretSchema,
  type SetProjectSecretRequest,
  SetProjectSecretRequestSchema,
} from './project-secret.ts';
export {
  formatProjectYaml,
  parseProjectYaml,
  renderProjectTemplate,
} from './project-yaml.ts';
export {
  type PodProviderCredential,
  PodProviderCredentialSchema,
  type PodProviderTokensResponse,
  PodProviderTokensResponseSchema,
  type ProviderId,
  ProviderIdSchema,
  type ProviderListResponse,
  ProviderListResponseSchema,
  type ProviderStatus,
  ProviderStatusSchema,
  type ProviderStatusState,
  ProviderStatusStateSchema,
  type UpsertProviderCredentialsRequest,
  UpsertProviderCredentialsRequestSchema,
} from './provider.ts';
export type {Resources} from './resources.ts';
export {
  type CreateScheduleRequest,
  CreateScheduleRequestSchema,
  CronExpressionSchema,
  type Schedule,
  ScheduleIdSchema,
  type ScheduleListResponse,
  ScheduleListResponseSchema,
  ScheduleNameSchema,
  ScheduleSchema,
  TimeZoneSchema,
  type UpdateScheduleRequest,
  UpdateScheduleRequestSchema,
} from './schedule.ts';
export {
  formatScheduleYaml,
  type ParseScheduleResult,
  parseScheduleYaml,
} from './schedule-yaml.ts';
export {
  formatSettingsYaml,
  parseSettingsYaml,
  renderSettingsTemplate,
  type User,
  type UserSettings,
  type UserSettingsResponse,
  UserSettingsResponseSchema,
  UserSettingsSchema,
} from './settings.ts';
export {
  type AgentState,
  AgentStateSchema,
  type CreateWorkspaceMessageRequest,
  CreateWorkspaceMessageRequestSchema,
  type CreateWorkspaceRequest,
  CreateWorkspaceRequestSchema,
  type PreviewUrl,
  PreviewUrlSchema,
  SshEd25519PublicKeySchema,
  type Workspace,
  type WorkspaceBranch,
  WorkspaceBranchSchema,
  type WorkspaceConnectResponse,
  WorkspaceConnectResponseSchema,
  WorkspaceIdSchema,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
  type WorkspaceMessage,
  WorkspaceMessageIdSchema,
  type WorkspaceMessageListResponse,
  WorkspaceMessageListResponseSchema,
  WorkspaceMessageSchema,
  WorkspaceNameSchema,
  WorkspaceRefSchema,
  type WorkspaceReport,
  WorkspaceReportSchema,
  WorkspaceSchema,
  type WorkspaceState,
  WorkspaceStateSchema,
  type WorkspaceUrlsResponse,
  WorkspaceUrlsResponseSchema,
} from './workspace.ts';
export {
  type ToolDefinition,
  WORKSPACE_TOOLS,
} from './workspace-tools.ts';

/** The request header that carries the CLI's version. */
export const API_VERSION_HEADER = 'x-sofa-cli-version';

/** The oldest CLI version the API accepts. */
export const MIN_CLI_VERSION = '0.8.0';

/** The body of `GET /healthz` and `GET /readyz`. */
export const HealthResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    database: z.literal('ok').optional(),
  }),
  z.object({
    ok: z.literal(false),
    /** The state of the database, which is `ok` while the API still starts its jobs. */
    database: z.enum(['ok', 'error']),
  }),
]);
/** The answer to a health probe. */
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** The state of the Mac that lends phones: `unknown` while Simlock's gateway does not answer. */
export const MacStateSchema = z.enum(['connected', 'disconnected', 'unknown']);
/** The state of the Mac that lends phones. */
export type MacState = z.infer<typeof MacStateSchema>;

/**
 * The states of the real Android phone of the Mac: `reclaiming` while it is cleaned up after a loan,
 * `untrusted` while it does not allow USB debugging, and `quarantined` if its cleanup failed.
 */
export const RealAndroidStateSchema = z.enum([
  'ready',
  'leased',
  'reclaiming',
  'unplugged',
  'untrusted',
  'quarantined',
]);
/** The state of the real Android phone of the Mac. */
export type RealAndroidState = z.infer<typeof RealAndroidStateSchema>;

const MacStatusSchema = z.object({
  state: MacStateSchema,
  /** The state of the real Android phone. Missing if the Mac is not connected or has none. */
  realAndroid: RealAndroidStateSchema.optional(),
});
/** The state of the Mac that lends phones, and of its real Android phone. */
export type MacStatus = z.infer<typeof MacStatusSchema>;

/** The body of `GET /v1/status`. */
export const StatusResponseSchema = z.object({
  version: z.string(),
  minCliVersion: z.string(),
  database: z.literal('ok'),
  /** The Mac that lends phones. Missing if Sofa has no phones, or is older than them. */
  mac: MacStatusSchema.optional(),
});
/** The control plane's version and database state. */
export type StatusResponse = z.infer<typeof StatusResponseSchema>;
