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
  type GitHubLoginResponse,
  GitHubLoginResponseSchema,
  type InboxResponse,
  InboxResponseSchema,
  type IngestEventRequest,
  type IngestEventResponse,
  IngestEventResponseSchema,
  type PrepareProjectRequest,
  type Project,
  type ProjectConfig,
  type ProjectListResponse,
  ProjectListResponseSchema,
  ProjectSchema,
  type ProviderId,
  type ProviderListResponse,
  ProviderListResponseSchema,
  type ProviderStatus,
  ProviderStatusSchema,
  type SaveGitHubLoginRequest,
  type Schedule,
  type ScheduleListResponse,
  ScheduleListResponseSchema,
  ScheduleSchema,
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
  type WorkspaceState,
  type WorkspaceUrlsResponse,
  WorkspaceUrlsResponseSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {CliError, formatDetails} from './cli-error.ts';

const REQUEST_TIMEOUT_MS = 5_000;
const CONNECTION_TIMEOUT_MS = 3_000;
/** Longer than the API can take, which asks GitHub up to 4 times, 15 seconds at most each. */
const GITHUB_LOGIN_TIMEOUT_MS = 70_000;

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
 * Opens the desk of the project called `name`: creates it if there is none, or wakes it if it sleeps.
 * Returns it, even if it failed.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function openDesk(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'projects', name)}/desk`);
}

/** The workspaces to ask for. */
interface WorkspaceFilter {
  /** Whether to return the removed ones too. False by default. */
  includeArchived?: boolean;
  /** The only state to return. */
  state?: WorkspaceState;
  /** The name of the only project to return. */
  project?: string;
}

/**
 * Returns the workspaces that a filter matches, newest first.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchWorkspaces(
  apiUrl: string,
  {includeArchived = false, state, project}: WorkspaceFilter,
): Promise<WorkspaceListResponse> {
  const query = new URLSearchParams({
    ...(includeArchived ? {includeArchived: 'true'} : {}),
    ...(state === undefined ? {} : {state}),
    ...(project === undefined ? {} : {project}),
  });
  const url = `${apiUrl}/v1/workspaces${query.size === 0 ? '' : `?${query}`}`;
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
 * @throws {ApiError} If the API refuses the request, or is too old to wake workspaces.
 * @throws {CliError} If the API is unreachable or answers something else.
 */
export function wakeWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/wake`);
}

/**
 * Creates a workspace.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function createWorkspace(
  apiUrl: string,
  workspace: CreateWorkspaceRequest,
): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${apiUrl}/v1/workspaces`, {body: workspace});
}

/**
 * Approves the proposed workspace with this name or ID, which then starts, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function approveWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/approve`);
}

/**
 * Dismisses the proposed workspace with this name or ID, whose events are then ignored for a while, and
 * returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function dismissWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  return request(WorkspaceSchema, 'POST', `${resourceUrl(apiUrl, 'workspaces', name)}/dismiss`);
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
 * @throws {CliError} If the API is unreachable, refuses the request, answers something else or is too
 *     old to put workspaces to sleep.
 */
export async function sleepWorkspace(apiUrl: string, name: string): Promise<Workspace> {
  const url = resourceUrl(apiUrl, 'workspaces', name);
  try {
    return await request(WorkspaceSchema, 'POST', `${url}/sleep`);
  } catch (error) {
    if (!(error instanceof ApiError) || ![404, 405, 501].includes(error.status)) {
      throw error;
    }
    if (error.status === 404) {
      // Either the workspace or the route is missing. This fails if it is the workspace
      await request(WorkspaceSchema, 'GET', url);
    }
    throw new CliError('Sleep is not supported by this Sofa server yet', {cause: error});
  }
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
 * Starts a job of the schedule with this ID now, and returns its workspace.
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
 * Pauses the event rule with this ID, or ends its pause and forgets its failures, and returns it.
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

/**
 * Returns the login of the user to GitHub, and the app to sign in to.
 *
 * @throws {ApiError} If nobody knows who the user is, or Sofa has no GitHub App.
 * @throws {CliError} If the API is unreachable or answers something else.
 */
export function fetchGitHubLogin(apiUrl: string): Promise<GitHubLoginResponse> {
  return request(GitHubLoginResponseSchema, 'GET', `${apiUrl}/v1/github-login`);
}

/**
 * Gives the control plane a new login of the user to GitHub, and returns it.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function saveGitHubLogin(
  apiUrl: string,
  login: SaveGitHubLoginRequest,
): Promise<GitHubLoginResponse> {
  return request(GitHubLoginResponseSchema, 'PUT', `${apiUrl}/v1/github-login`, {
    body: login,
    timeoutMs: GITHUB_LOGIN_TIMEOUT_MS,
  });
}

/**
 * Makes the control plane end and forget the login of the user to GitHub, if there is one.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function deleteGitHubLogin(apiUrl: string): Promise<GitHubLoginResponse> {
  return request(GitHubLoginResponseSchema, 'DELETE', `${apiUrl}/v1/github-login`, {
    timeoutMs: GITHUB_LOGIN_TIMEOUT_MS,
  });
}

function resourceUrl(
  apiUrl: string,
  collection: 'event-rules' | 'projects' | 'providers' | 'schedules' | 'workspaces',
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
