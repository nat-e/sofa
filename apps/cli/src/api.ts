import {
  API_VERSION_HEADER,
  ErrorEnvelopeSchema,
  type StatusResponse,
  StatusResponseSchema,
} from '@sofa/contract';
import {CliError} from './cli-error.ts';

const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Returns the control plane's status.
 *
 * @throws {CliError} If the API is unreachable, refuses the request or answers something else.
 */
export async function fetchStatus(apiUrl: string): Promise<StatusResponse> {
  const {response, body} = await get(`${apiUrl}/v1/status`);

  if (!response.ok) {
    const envelope = ErrorEnvelopeSchema.safeParse(body);
    const reason = envelope.success ? envelope.data.error.message : `HTTP ${response.status}`;
    const hint = response.status === 426 ? ` (this is ${SOFA_CLI_VERSION}). Upgrade sofa` : '';
    throw new CliError(`${apiUrl} refused the request: ${reason}${hint}`);
  }

  const status = StatusResponseSchema.safeParse(body);
  if (!status.success) {
    throw new CliError(`${apiUrl} did not answer like a Sofa API. Check its URL`);
  }
  return status.data;
}

/** Sends a request and reads its response, whose body is undefined unless it is JSON. */
async function get(url: string): Promise<{response: Response; body: unknown}> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      headers: {[API_VERSION_HEADER]: SOFA_CLI_VERSION},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new CliError(`Cannot reach ${url}. Check that Tailscale is connected`, {cause: error});
  }

  try {
    return {response, body: JSON.parse(text)};
  } catch {
    return {response, body: undefined};
  }
}
