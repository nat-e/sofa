import {setTimeout as sleep} from 'node:timers/promises';
import {type PodCommand, type PodCommandResult, PodCommandSchema} from '@sofa/contract';
import {fetchAsWorkspace} from './agent.ts';

/** The time a request for a command can take: more than the 25 seconds the control plane holds it. */
const POLL_TIMEOUT_MS = 35_000;

/** An error thrown when the control plane no longer accepts the workspace's token. */
class RevokedTokenError extends Error {
  override readonly name = 'RevokedTokenError';
}

/** The control plane's commands for this workspace. */
interface CommandSource {
  /**
   * Waits for the next command. Returns null if there is none for a while.
   *
   * @throws {RevokedTokenError}
   */
  next(): Promise<PodCommand | null>;
  /**
   * Sends the result of a command. One that comes too late is only logged.
   *
   * @throws {RevokedTokenError}
   */
  sendResult(id: string, result: PodCommandResult): Promise<void>;
}

/** Returns the commands for the workspace with `token`. */
function createCommandSource(apiUrl: string, token: string): CommandSource {
  const url = `${apiUrl}/internal/commands`;
  return {
    async next() {
      const response = await fetchAsWorkspace(url, token, {
        method: 'GET',
        timeoutMs: POLL_TIMEOUT_MS,
      });
      if (response.status === 204) {
        return null;
      }
      await checkAnswer(response);
      return PodCommandSchema.parse(await response.json());
    },

    async sendResult(id, result) {
      const response = await fetchAsWorkspace(`${url}/${id}/result`, token, {
        method: 'POST',
        body: result,
      });
      if (response.status === 404) {
        await response.body?.cancel();
        console.error('The control plane no longer waits for the result of a command');
        return;
      }
      await checkAnswer(response);
      await response.body?.cancel();
    },
  };
}

async function checkAnswer(response: Response): Promise<void> {
  if (response.ok) {
    return;
  }
  await response.body?.cancel();
  const message = `The control plane answered HTTP ${response.status}`;
  throw response.status === 401 ? new RevokedTokenError(message) : new Error(message);
}

interface FollowOptions {
  /** The time to wait after a first failure, which doubles with each other one. */
  minRetryMs?: number;
  maxRetryMs?: number;
}

/**
 * Runs the control plane's commands for the workspace with `token`, one after the other, and sends
 * their results. Ends once the token is revoked.
 */
export async function followCommands(
  apiUrl: string,
  token: string,
  runCommand: (command: PodCommand) => Promise<PodCommandResult>,
  {minRetryMs = 1_000, maxRetryMs = 15_000}: FollowOptions = {},
): Promise<void> {
  const source = createCommandSource(apiUrl, token);
  let retryMs = minRetryMs;
  for (;;) {
    try {
      const command = await source.next();
      if (command) {
        await source.sendResult(command.id, await runCommand(command));
      }
      retryMs = minRetryMs;
    } catch (error) {
      if (error instanceof RevokedTokenError) {
        console.error('Stopped waiting for commands', error);
        return;
      }
      console.error('Could not follow the commands', error);
      await sleep(retryMs);
      retryMs = Math.min(retryMs * 2, maxRetryMs);
    }
  }
}
