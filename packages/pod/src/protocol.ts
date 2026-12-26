import type {AgentState, GitCredentialRequest, GitCredentialResponse} from '@sofa/contract';

/** The Unix socket of `sofa-agent`, which the other processes of the pod connect to. */
export const SOCKET_PATH = '/tmp/sofa-agent.sock';

/** The variable that is `1` in the workspace's first tab. */
export const PRIMARY_TAB_VARIABLE = 'SOFA_PRIMARY_TAB';
/** The variable that is `1` in a tab whose Pi was opened with a prompt. */
export const INITIAL_PROMPT_VARIABLE = 'SOFA_INITIAL_PROMPT';

/** The state of a Pi tab. It lasts until the tab sends another one or disconnects. */
export interface TabState {
  state: AgentState;
  /** The question a `waiting` Pi asks. */
  waitingFor?: string;
  /** Whether it is the workspace's first tab, which gets the messages. */
  primary?: boolean;
}

/** The end of a workspace's setup. */
export interface Readiness {
  /** The host key of the workspace's SSH server, if it has one. */
  sshHostPublicKey?: string;
}

/** A request of `sofa-agent` to a Pi tab, to give Pi a message. A tab answers with a `MessageAck`. */
export interface TabDirective {
  type: 'deliver-message';
  id: string;
  text: string;
}

/** The answer of a tab to a `TabDirective`. */
export interface MessageAck {
  /** The ID of the message. */
  id: string;
  /** Whether Pi has the message. If not, `sofa-agent` tries again later. */
  ok: boolean;
}

/**
 * A message to `sofa-agent`: the state of a Pi tab, its answer to a `TabDirective`, that the workspace
 * is set up, or a request for a Git credential. Only the last one has an answer, a
 * `GitCredentialReply`.
 */
export type AgentMessage =
  | ({type: 'state'} & TabState)
  | ({type: 'message-ack'} & MessageAck)
  | ({type: 'ready'} & Readiness)
  | ({type: 'git-credential'} & GitCredentialRequest);

/** A failed request, with the control plane's error or one of `sofa-agent`'s own. */
export interface AgentError {
  ok: false;
  code: string;
  message: string;
}

/** The answer of `sofa-agent` to a request for a Git credential. */
export type GitCredentialReply = {ok: true; credential: GitCredentialResponse} | AgentError;

/** Returns the line that carries a message or its answer. */
export function encodeMessage(message: AgentMessage | GitCredentialReply | TabDirective): string {
  // Node's readline also ends a line at these two, which JSON leaves as they are
  const json = JSON.stringify(message)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `${json}\n`;
}
