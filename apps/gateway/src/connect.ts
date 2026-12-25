import {
  API_VERSION_HEADER,
  ErrorEnvelopeSchema,
  MIN_CLI_VERSION,
  type WorkspaceConnectResponse,
  WorkspaceConnectResponseSchema,
} from '@sofa/contract';

const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Returns how to connect to a workspace, given its name or ID.
 *
 * @throws {Error} If the workspace cannot be reached. The message is for the user.
 */
export async function fetchConnection(
  apiUrl: string,
  workspace: string,
): Promise<WorkspaceConnectResponse> {
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch(`${apiUrl}/v1/workspaces/${encodeURIComponent(workspace)}/connect`, {
      headers: {[API_VERSION_HEADER]: MIN_CLI_VERSION},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    answer = await response.json();
  } catch (error) {
    throw new Error('The Sofa API does not answer', {cause: error});
  }

  if (!response.ok) {
    const envelope = ErrorEnvelopeSchema.safeParse(answer).data;
    throw new Error(envelope?.error.message ?? `The Sofa API answered HTTP ${response.status}`);
  }
  const connection = WorkspaceConnectResponseSchema.safeParse(answer);
  if (!connection.success) {
    throw new Error('The Sofa API gave an invalid answer', {cause: connection.error});
  }
  return connection.data;
}
