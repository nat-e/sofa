import {
  API_VERSION_HEADER,
  ErrorEnvelopeSchema,
  type Project,
  type ProjectConfig,
  type ProjectListResponse,
  ProjectListResponseSchema,
  ProjectSchema,
  type StatusResponse,
  StatusResponseSchema,
} from '@sofa/contract';
import type {z} from 'zod';
import {CliError, formatDetails} from './cli-error.ts';

const REQUEST_TIMEOUT_MS = 5_000;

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
  return request(ProjectSchema, 'GET', projectUrl(apiUrl, name));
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
  return request(ProjectSchema, 'PUT', projectUrl(apiUrl, name), config);
}

function projectUrl(apiUrl: string, name: string): string {
  // `fetch` resolves these even when encoded, which would request another path
  if (name === '.' || name === '..') {
    throw new CliError(`Invalid project name: ${name}`);
  }
  return `${apiUrl}/v1/projects/${encodeURIComponent(name)}`;
}

/** Sends a request, with `body` as JSON, and returns the answer that `schema` describes. */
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
      throw new CliError(`${origin} refused the request: HTTP ${response.status}`);
    }
    const {message, details = []} = envelope.data.error;
    const hint = response.status === 426 ? ` (this is ${SOFA_CLI_VERSION}). Upgrade sofa` : '';
    throw new CliError(
      [`${origin} refused the request: ${message}${hint}`, ...formatDetails(details)].join('\n'),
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
