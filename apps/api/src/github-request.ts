import {describeError} from './log.ts';

const DEFAULT_TIMEOUT_MS = 10_000;

/** An error thrown when GitHub does not answer, or not with what Sofa asked for. */
export class GitHubApiError extends Error {
  override readonly name = 'GitHubApiError';
}

/** The OAuth client of Sofa's GitHub App. */
export interface GitHubClient {
  id: string;
  secret: string;
}

/** An answer of GitHub, whatever its status. */
export interface GitHubAnswer {
  status: number;
  /** The JSON of the answer, or undefined if it has none. */
  body: unknown;
}

interface GitHubRequest {
  method: 'DELETE' | 'GET' | 'POST';
  headers?: {authorization: string};
  /** A text is sent as JSON, and parameters as a form. */
  body?: string | URLSearchParams;
  timeoutMs?: number;
  /** Ends the request before its timeout. */
  signal?: AbortSignal;
}

/**
 * Sends a request to GitHub.
 *
 * @throws {GitHubApiError} If it does not answer. The error has nothing of the request.
 */
export async function requestGitHub(
  url: string,
  {method, headers, body, timeoutMs = DEFAULT_TIMEOUT_MS, signal}: GitHubRequest,
): Promise<GitHubAnswer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        'accept': 'application/json',
        'user-agent': 'sofa-api',
        // `fetch` sets that of a form
        ...(typeof body === 'string' ? {'content-type': 'application/json'} : {}),
        ...(headers ?? {}),
      },
      body,
      // Another server must not get a token or the secret
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    return {status: response.status, body: await response.json().catch(() => undefined)};
  } catch (error) {
    // Without the error itself, which nothing guarantees to have no secret
    const {errorName, errorCode} = describeError(error);
    throw new GitHubApiError(`No answer from GitHub (${errorCode ?? errorName})`);
  }
}

/**
 * Sends a request about the tokens that users gave a client, as that client, until `signal` ends it.
 *
 * @throws {GitHubApiError} If GitHub does not answer. The error has nothing of the request.
 */
export function requestAsClient(
  {id, secret}: GitHubClient,
  method: 'DELETE' | 'POST',
  path: 'grant' | 'token/scoped',
  body: object,
  signal?: AbortSignal,
): Promise<GitHubAnswer> {
  const url = `https://api.github.com/applications/${encodeURIComponent(id)}/${path}`;
  const authorization = `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  return requestGitHub(url, {method, headers: {authorization}, body: JSON.stringify(body), signal});
}
