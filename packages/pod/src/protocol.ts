import type {AgentState} from '@sofa/contract';

/** The Unix socket of `sofa-agent`, which the other processes of the pod connect to. */
export const SOCKET_PATH = '/tmp/sofa-agent.sock';

/** The state of a Pi tab. It lasts until the tab sends another one or disconnects. */
export interface TabState {
  state: AgentState;
  /** The question a `waiting` Pi asks. */
  waitingFor?: string;
}

/** The end of a workspace's setup. */
export interface Readiness {
  /** The host key of the workspace's SSH server, if it has one. */
  sshHostPublicKey?: string;
}

/** A message to `sofa-agent`: the state of a Pi tab, or that the workspace is set up. */
export type AgentMessage = ({type: 'state'} & TabState) | ({type: 'ready'} & Readiness);

/** Returns the line that carries a message. */
export function encodeMessage(message: AgentMessage): string {
  return `${JSON.stringify(message)}\n`;
}
