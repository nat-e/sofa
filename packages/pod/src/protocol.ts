import type {AgentMessage} from './agent-message.ts';

/** The Unix socket of `sofa-agent`, which the other processes of the pod connect to. */
export const SOCKET_PATH = '/tmp/sofa-agent.sock';

/** The file with the project's instructions, which only exists when there are some. */
export const INSTRUCTIONS_PATH = '/tmp/sofa-instructions.md';

/** Returns the line that carries a message. */
export function encodeMessage(message: AgentMessage): string {
  return `${JSON.stringify(message)}\n`;
}
