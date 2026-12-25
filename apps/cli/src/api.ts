import {
  API_VERSION_HEADER,
  type CreateWorkspaceRequest,
  ErrorEnvelopeSchema,
  type Project,
  type ProjectConfig,
  type ProjectListResponse,
  ProjectListResponseSchema,
  ProjectSchema,
  type StatusResponse,
  StatusResponseSchema,
  type Workspace,
  type WorkspaceListResponse,
  WorkspaceListResponseSchema,
  WorkspaceSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {CliError, formatDetails} from './cli-error.ts';

const REQUEST_TIMEOUT_MS = 5_000;

/** An answer of the API that refuses the request. */
class RefusedError extends CliError {
  override readonly name = 'RefusedError';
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
  return request(ProjectSchema, 'POST', `${apiUrl}/v1/projects`, config);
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
  return request(ProjectSchema, 'PUT', resourceUrl(apiUrl, 'projects', name), config);
}

/**
 * Returns the workspaces, newest first.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export function fetchWorkspaces(
  apiUrl: string,
  {includeArchived}: {includeArchived: boolean},
): Promise<WorkspaceListResponse> {
  const query = includeArchived ? '?includeArchived=true' : '';
  return request(WorkspaceListResponseSchema, 'GET', `${apiUrl}/v1/workspaces${query}`);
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
  return request(WorkspaceSchema, 'POST', `${apiUrl}/v1/workspaces`, workspace);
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
    if (!(error instanceof RefusedError) || ![404, 405, 501].includes(error.status)) {
      throw error;
    }
    if (error.status === 404) {
      // Either the workspace or the route is missing. This fails if it is the workspace
      await request(WorkspaceSchema, 'GET', url);
    }
    throw new CliError('Sleep is not supported by this Sofa server yet', {cause: error});
  }
}

function resourceUrl(apiUrl: string, collection: 'projects' | 'workspaces', name: string): string {
  // `fetch` resolves these even when encoded, which would request another path
  if (name === '.' || name === '..') {
    throw new CliError(`Invalid name: ${name}`);
  }
  return `${apiUrl}/v1/${collection}/${encodeURIComponent(name)}`;
}

/**
 * Sends a request, with `body` as JSON, and returns the answer that `schema` describes.
 *
 * @throws {RefusedError} If the API answers with an error.
 * @throws {CliError} If it is unreachable or answers something else.
 */
async function request<Schema extends z.ZodType>(
  schema: Schema,
  method: string,
  url: string,
  body?: unknown,
): Promise<z.infer<Schema>> {
  const {response, answer} = await send(url, {
    method,
    headers: {[API_VERSION_HEADER]: SOFA_CLI_VERSION, 'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const {origin} = new URL(url);

  if (!response.ok) {
    const envelope = ErrorEnvelopeSchema.safeParse(answer);
    if (!envelope.success) {
      throw new RefusedError(
        `${origin} refused the request: HTTP ${response.status}`,
        response.status,
      );
    }
    const {message, details = []} = envelope.data.error;
    const hint = response.status === 426 ? ` (this is ${SOFA_CLI_VERSION}). Upgrade sofa` : '';
    throw new RefusedError(
      [`${origin} refused the request: ${message}${hint}`, ...formatDetails(details)].join('\n'),
      response.status,
    );
  }

  const result = schema.safeParse(answer);
  if (!result.success) {
    throw new CliError(`${origin} did not answer like a Sofa API. Check its URL`);
  }
  return result.data;
}

/** Sends a request and reads its answer, which is undefined unless it is JSON. */
async function send(
  url: string,
  init: RequestInit,
): Promise<{response: Response; answer: unknown}> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)});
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
