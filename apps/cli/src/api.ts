import {
  API_VERSION_HEADER,
  type CreateEventRuleRequest,
  type CreateScheduleRequest,
  type CreateWorkspaceRequest,
  ErrorEnvelopeSchema,
  type EventRule,
  type EventRuleListResponse,
  EventRuleListResponseSchema,
  EventRuleSchema,
  type InboxResponse,
  InboxResponseSchema,
  type IngestEventRequest,
  type IngestEventResponse,
  IngestEventResponseSchema,
  type LoginListResponse,
  LoginListResponseSchema,
  type LoginStatus,
  LoginStatusSchema,
  type PrepareProjectRequest,
  type Project,
  type ProjectConfig,
  type ProjectListResponse,
  ProjectListResponseSchema,
  ProjectSchema,
  type ProjectSecret,
  type ProjectSecretListResponse,
  ProjectSecretListResponseSchema,
  ProjectSecretSchema,
  type ProviderId,
  type ProviderListResponse,
  ProviderListResponseSchema,
  type ProviderStatus,
  ProviderStatusSchema,
  type Schedule,
  type ScheduleListResponse,
  ScheduleListResponseSchema,
  ScheduleSchema,
  type SetProjectSecretRequest,
  type StatusResponse,
  StatusResponseSchema,
  type UpdateEventRuleRequest,
  type UpdateScheduleRequest,
  type UpsertProviderCredentialsRequest,
  type UserSettings,
  type UserSettingsResponse,
  UserSettingsResponseSchema,
  type Workspace,
  type WorkspaceConnectResponse,
  WorkspaceConnectResponseSchema,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
  WorkspaceSchema,
  type WorkspaceUrlsResponse,
  WorkspaceUrlsResponseSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {CliError, formatDetails} from './cli-error.ts';

const REQUEST_TIMEOUT_MS = 5_000;
const CONNECTION_TIMEOUT_MS = 3_000;
/** Longer than the API can take, which asks GitHub up to 4 times, 15 seconds at most each. */
const LOGOUT_TIMEOUT_MS = 70_000;

/** An error thrown when the API answers a request with an error. */
export class ApiError extends CliError {
  override readonly name = 'ApiError';
  /** The HTTP status of the answer. */
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Returns the control plane's status.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchStatus(apiUrl: string): Promise<StatusResponse> {
  return request(StatusResponseSchema, 'GET', `${apiUrl}/v1/status`);
}

/**
 * Returns what needs the user now, most urgent first.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchInbox(apiUrl: string): Promise<InboxResponse> {
  return request(InboxResponseSchema, 'GET', `${apiUrl}/v1/inbox`);
}

/**
 * Returns the user, with their settings.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchSettings(apiUrl: string): Promise<UserSettingsResponse> {
  return request(UserSettingsResponseSchema, 'GET', `${apiUrl}/v1/settings`);
}

/**
 * Replaces all the settings of the user, and returns both.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function replaceSettings(
  apiUrl: string,
  settings: UserSettings,
): Promise<UserSettingsResponse> {
  return request(UserSettingsResponseSchema, 'PUT', `${apiUrl}/v1/settings`, {body: settings});
}

/**
 * Returns all projects.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchProjects(apiUrl: string): Promise<ProjectListResponse> {
  return request(ProjectListResponseSchema, 'GET', `${apiUrl}/v1/projects`);
}

/**
 * Returns the project called `name`.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchProject(apiUrl: string, name: string): Promise<Project> {
  return request(ProjectSchema, 'GET', resourceUrl(apiUrl, 'projects', name));
}

/**
 * Creates a project.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function createProject(apiUrl: string, config: ProjectConfig): Promise<Project> {
  return request(ProjectSchema, 'POST', `${apiUrl}/v1/projects`, {body: config});
}

/**
 * Replaces the config of the project called `name`.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function replaceProject(
  apiUrl: string,
  name: string,
  config: ProjectConfig,
): Promise<Project> {
  return request(ProjectSchema, 'PUT', resourceUrl(apiUrl, 'projects', name), {body: config});
}

/**
 * Deletes the project called `name`, with the history of its removed workspaces.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteProject(apiUrl: string, name: string): Promise<void> {
  return requestNoContent('DELETE', resourceUrl(apiUrl, 'projects', name));
}

/**
 * Pauses the project called `name`, or ends its pause, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function changeProjectPause(
  apiUrl: string,
  name: string,
  action: 'pause' | 'resume',
): Promise<Project> {
  return request(ProjectSchema, 'POST', `${resourceUrl(apiUrl, 'projects', name)}/${action}`);
}

/**
 * Queues a prepare of the copy that new workspaces of the project called `name` start from, and returns
 * the project.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function prepareProject(
  apiUrl: string,
  name: string,
  prepare: PrepareProjectRequest,
): Promise<Project> {
  const url = `${resourceUrl(apiUrl, 'projects', name)}/prepare`;
  return request(ProjectSchema, 'POST', url, {body: prepare});
}

/**
 * Returns the secrets of the project called `project`, without their values.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchSecrets(apiUrl: string, project: string): Promise<ProjectSecretListResponse> {
  const url = `${resourceUrl(apiUrl, 'projects', project)}/secrets`;
  return request(ProjectSecretListResponseSchema, 'GET', url);
}

/**
 * Sets a secret of the project called `project`, in place of an earlier one with the same name.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function setSecret(
  apiUrl: string,
  project: string,
  name: string,
  value: string,
): Promise<ProjectSecret> {
  const body: SetProjectSecretRequest = {value};
  return request(ProjectSecretSchema, 'PUT', secretUrl(apiUrl, project, name), {body});
}

/**
 * Deletes a secret of the project called `project`, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteSecret(
  apiUrl: string,
  project: string,
  name: string,
): Promise<ProjectSecret> {
  return request(ProjectSecretSchema, 'DELETE', secretUrl(apiUrl, project, name));
}

function secretUrl(apiUrl: string, project: string, name: string): string {
  return `${resourceUrl(apiUrl, 'projects', project)}/secrets/${encodeURIComponent(name)}`;
}

interface FetchWorkspacesOptions {
  /** Whether to return the removed ones too. */
  includeArchived: boolean;
}

/**
 * Returns the workspaces, newest first.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchWorkspaces(
  apiUrl: string,
  {includeArchived}: FetchWorkspacesOptions,
): Promise<WorkspaceListResponse> {
  const url = `${apiUrl}/v1/workspaces${includeArchived ? '?includeArchived=true' : ''}`;
  return request(WorkspaceListResponseSchema, 'GET', url);
}

/**
 * Returns the workspace with this name or ID.
 *
 * @throws {ApiError} If the API refuses the request, such as with 404.
 * @throws {CliError} If the API is unreachable or answers something else.
 */
export function fetchWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'GET', resourceUrl(apiUrl, 'workspaces', name));
}

/**
 * Returns how the gateway connects to a workspace, which only succeeds when it can.
 *
 * @throws {ApiError} If the workspace is missing, not running or unreachable.
 * @throws {CliError} If the API is unreachable or answers something else.
 */
export function fetchConnection(apiUrl: string, name: string): Promise<WorkspaceConnectResponse> {
  const url = `${resourceUrl(apiUrl, 'workspaces', name)}/connect`;
  return request(WorkspaceConnectResponseSchema, 'GET', url, {timeoutMs: CONNECTION_TIMEOUT_MS});
}

/**
 * Returns the secret URLs of the previews of the workspace with this name or ID.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchWorkspaceUrls(apiUrl: string, name: string): Promise<WorkspaceUrlsResponse> {
  const url = `${resourceUrl(apiUrl, 'workspaces', name)}/urls`;
  return request(WorkspaceUrlsResponseSchema, 'GET', url);
}

/**
 * Wakes the workspace with this name or ID if it sleeps, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function wakeWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/wake`);
}

/**
 * Restarts the workspace with this name or ID on its files, so that it gets the current settings and
 * secrets, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function restartWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/restart`);
}

/**
 * Creates a workspace, without a first message for Pi: the user writes that in the workspace.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function createWorkspace(
  apiUrl: string,
  workspace: Omit<CreateWorkspaceRequest, 'prompt'>,
): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${apiUrl}/v1/workspaces`, {body: workspace});
}

/**
 * Queues the failed workspace with this name or ID again, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function retryWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/retry`);
}

/**
 * Removes the workspace with this name or ID, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function removeWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'DELETE', resourceUrl(apiUrl, 'workspaces', name));
}

/**
 * Puts the workspace with this name or ID to sleep, which keeps its files, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function sleepWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/sleep`);
}

/**
 * Returns the schedules by project and name, only those of the project called `project` if it is given.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchSchedules(apiUrl: string, project?: string): Promise<ScheduleListResponse> {
  const query = project === undefined ? '' : `?${new URLSearchParams({project})}`;
  return request(ScheduleListResponseSchema, 'GET', `${apiUrl}/v1/schedules${query}`);
}

/**
 * Returns the schedule with this ID.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchSchedule(apiUrl: string, id: string): Promise<Schedule> {
  return request(ScheduleSchema, 'GET', resourceUrl(apiUrl, 'schedules', id));
}

/**
 * Creates a schedule.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function createSchedule(apiUrl: string, schedule: CreateScheduleRequest): Promise<Schedule> {
  return request(ScheduleSchema, 'POST', `${apiUrl}/v1/schedules`, {body: schedule});
}

/**
 * Changes the given fields of the schedule with this ID, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function updateSchedule(
  apiUrl: string,
  id: string,
  changes: UpdateScheduleRequest,
): Promise<Schedule> {
  return request(ScheduleSchema, 'PUT', resourceUrl(apiUrl, 'schedules', id), {body: changes});
}

/**
 * Pauses the schedule with this ID, or ends its pause, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function changeSchedulePause(
  apiUrl: string,
  id: string,
  action: 'pause' | 'resume',
): Promise<Schedule> {
  return request(ScheduleSchema, 'POST', `${resourceUrl(apiUrl, 'schedules', id)}/${action}`);
}

/**
 * Deletes the schedule with this ID, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteSchedule(apiUrl: string, id: string): Promise<Schedule> {
  return request(ScheduleSchema, 'DELETE', resourceUrl(apiUrl, 'schedules', id));
}

/**
 * Runs the schedule with this ID now, and returns the new workspace.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function runSchedule(apiUrl: string, id: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'schedules', id)}/run`);
}

/**
 * Returns the event rules in order, only those of the project called `project` if it is given.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchEventRules(apiUrl: string, project?: string): Promise<EventRuleListResponse> {
  const query = project === undefined ? '' : `?${new URLSearchParams({project})}`;
  return request(EventRuleListResponseSchema, 'GET', `${apiUrl}/v1/event-rules${query}`);
}

/**
 * Returns the event rule with this ID.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchEventRule(apiUrl: string, id: string): Promise<EventRule> {
  return request(EventRuleSchema, 'GET', resourceUrl(apiUrl, 'event-rules', id));
}

/**
 * Creates an event rule.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function createEventRule(apiUrl: string, rule: CreateEventRuleRequest): Promise<EventRule> {
  return request(EventRuleSchema, 'POST', `${apiUrl}/v1/event-rules`, {body: rule});
}

/**
 * Changes the given fields of the event rule with this ID, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function updateEventRule(
  apiUrl: string,
  id: string,
  changes: UpdateEventRuleRequest,
): Promise<EventRule> {
  return request(EventRuleSchema, 'PUT', resourceUrl(apiUrl, 'event-rules', id), {body: changes});
}

/**
 * Pauses the event rule with this ID, or ends its pause, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function changeEventRulePause(
  apiUrl: string,
  id: string,
  action: 'pause' | 'resume',
): Promise<EventRule> {
  return request(EventRuleSchema, 'POST', `${resourceUrl(apiUrl, 'event-rules', id)}/${action}`);
}

/**
 * Deletes the event rule with this ID, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteEventRule(apiUrl: string, id: string): Promise<EventRule> {
  return request(EventRuleSchema, 'DELETE', resourceUrl(apiUrl, 'event-rules', id));
}

/**
 * Sends an event to the control plane, and returns what became of it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function sendEvent(apiUrl: string, event: IngestEventRequest): Promise<IngestEventResponse> {
  return request(IngestEventResponseSchema, 'POST', `${apiUrl}/v1/events`, {body: event});
}

/**
 * Returns the state of the login to each model subscription.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchProviders(apiUrl: string): Promise<ProviderListResponse> {
  return request(ProviderListResponseSchema, 'GET', `${apiUrl}/v1/providers`);
}

/**
 * Gives the control plane a new login to a model subscription, and returns its state.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function saveProviderLogin(
  apiUrl: string,
  provider: ProviderId,
  credentials: UpsertProviderCredentialsRequest,
): Promise<ProviderStatus> {
  const url = resourceUrl(apiUrl, 'providers', provider);
  return request(ProviderStatusSchema, 'PUT', url, {body: credentials});
}

/**
 * Makes the control plane forget the login to a model subscription, and returns its state.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteProviderLogin(apiUrl: string, provider: ProviderId): Promise<ProviderStatus> {
  return request(ProviderStatusSchema, 'DELETE', resourceUrl(apiUrl, 'providers', provider));
}

/** A service that each user signs in to with an account of their own: GitHub, or a project's Metorial. */
export type UserService = {service: 'github'} | {service: 'metorial'; project: string};

/**
 * Returns what the user can sign in to with accounts of their own.
 *
 * @throws {ApiError} If the API refuses the request, such as with 403 if nobody knows who the user is.
 * @throws {CliError} If the API is unreachable or answers something else.
 */
export function fetchLogins(apiUrl: string): Promise<LoginListResponse> {
  return request(LoginListResponseSchema, 'GET', `${apiUrl}/v1/logins`);
}

/**
 * Makes the control plane end and forget the login of the user to GitHub or to the Metorial of a project, if
 * there is one, and returns its state.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteLogin(apiUrl: string, target: UserService): Promise<LoginStatus> {
  const url =
    target.service === 'github'
      ? `${apiUrl}/v1/logins/github`
      : resourceUrl(apiUrl, 'logins/metorial', target.project);
  return request(LoginStatusSchema, 'DELETE', url, {timeoutMs: LOGOUT_TIMEOUT_MS});
}

function resourceUrl(
  apiUrl: string,
  collection:
    | 'event-rules'
    | 'logins/metorial'
    | 'projects'
    | 'providers'
    | 'schedules'
    | 'workspaces',
  name: string,
): string {
  // `fetch` resolves these even when encoded, which would request another path
  if (name === '.' || name === '..') {
    throw new CliError(`Invalid name: ${name}`);
  }
  return `${apiUrl}/v1/${collection}/${encodeURIComponent(name)}`;
}

interface ApiRequestOptions {
  body?: unknown;
  /** The time to wait for the whole answer. */
  timeoutMs?: number;
}

/**
 * Sends a request, with `body` as JSON, and returns the answer that `schema` describes.
 *
 * @throws {ApiError} If the API answers with an error.
 * @throws {CliError} If it is unreachable or answers something else.
 */
async function request<Schema extends z.ZodType>(
  schema: Schema,
  method: string,
  url: string,
  options?: ApiRequestOptions,
): Promise<z.infer<Schema>> {
  const {answer} = await requestAnswer(method, url, options);
  const result = schema.safeParse(answer);
  if (!result.success) {
    throw notSofaError(url);
  }
  return result.data;
}

/**
 * Sends a request that the API answers with 204 No Content.
 *
 * @throws {ApiError} If the API answers with an error.
 * @throws {CliError} If it is unreachable or answers something else.
 */
async function requestNoContent(method: string, url: string): Promise<void> {
  const {response} = await requestAnswer(method, url);
  if (response.status !== 204) {
    throw notSofaError(url);
  }
}

/**
 * Sends a request, with `body` as JSON, and returns the response with its answer, as `send` reads it.
 *
 * @throws {ApiError} If the API answers with an error.
 * @throws {CliError} If it is unreachable.
 */
async function requestAnswer(
  method: string,
  url: string,
  {body, timeoutMs = REQUEST_TIMEOUT_MS}: ApiRequestOptions = {},
): Promise<{response: Response; answer: unknown}> {
  const {response, answer} = await send(url, {
    method,
    headers: {[API_VERSION_HEADER]: SOFA_CLI_VERSION, 'content-type': 'application/json'},
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const {origin} = new URL(url);
    const envelope = ErrorEnvelopeSchema.safeParse(answer);
    if (!envelope.success) {
      throw new ApiError(`${origin} refused the request: HTTP ${response.status}`, response.status);
    }
    const {message, details = []} = envelope.data.error;
    const hint = response.status === 426 ? ` (this is ${SOFA_CLI_VERSION}). Upgrade sofa` : '';
    throw new ApiError(
      [`${origin} refused the request: ${message}${hint}`, ...formatDetails(details)].join('\n'),
      response.status,
    );
  }

  return {response, answer};
}

/** Returns the error for an answer that Sofa's API never gives. */
function notSofaError(url: string): CliError {
  return new CliError(`${new URL(url).origin} did not answer like a Sofa API. Check its URL`);
}

/** Sends a request and reads its answer, which is undefined unless it is JSON. */
async function send(
  url: string,
  init: RequestInit,
): Promise<{response: Response; answer: unknown}> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, init);
    text = await response.text();
  } catch (error) {
    throw new CliError(`Cannot reach ${url}. Check that Tailscale is connected`, {cause: error});
  }

  try {
    return {response, answer: JSON.parse(text)};
  } catch {
    return {response, answer: undefined};
  }
}
