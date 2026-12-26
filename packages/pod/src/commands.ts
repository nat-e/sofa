import {type PodCommand, type PodCommandResult, PodCommandSchema} from '@sofa/contract';
import {fetchAsWorkspace} from './agent.ts';
import {
  type FollowOptions,
  followControlPlane,
  POLL_TIMEOUT_MS,
  RevokedTokenError,
} from './follow.ts';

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

/** Returns the commands for the workspace with `token`, until `signal` aborts. */
function createCommandSource(apiUrl: string, token: string, signal?: AbortSignal): CommandSource {
  const url = `${apiUrl}/internal/commands`;
  return {
    async next() {
      const response = await fetchAsWorkspace(url, token, {
        method: 'GET',
        timeoutMs: POLL_TIMEOUT_MS,
        signal,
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
        signal,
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

/**
 * Runs the control plane's commands for the workspace with `token`, one after the other, and sends
 * their results. Ends once the token is revoked or the signal aborts: a command that runs then still
 * ends, but its result is not sent.
 */
export async function followCommands(
  apiUrl: string,
  token: string,
  runCommand: (command: PodCommand) => Promise<PodCommandResult>,
  options: FollowOptions = {},
): Promise<void> {
  const source = createCommandSource(apiUrl, token, options.signal);
  const runNext = async () => {
    const command = await source.next();
    if (command) {
      await source.sendResult(command.id, await runCommand(command));
    }
  };
  await followControlPlane('commands', runNext, options);
}
