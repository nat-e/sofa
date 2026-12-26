import type {AgentState, GitCredentialRequest, GitCredentialResponse} from '@sofa/contract';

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

/** The request of `sofa-agent` that a Pi tab reloads its config, during the sync with this ID. */
export interface ReloadRequest {
  type: 'reload';
  syncId: string;
}

/** The answer of a Pi tab to a `ReloadRequest`. */
export interface ReloadAck {
  syncId: string;
  /** The time of the reload: now, or once the tab is idle. */
  status: 'reloading' | 'deferred';
}

/**
 * A message to `sofa-agent`: the state of a Pi tab, its answer to a `ReloadRequest`, that the workspace
 * is set up, or a request for a Git credential. Only the last one has an answer, a
 * `GitCredentialReply`.
 */
export type AgentMessage =
  | ({type: 'state'} & TabState)
  | ({type: 'reload-ack'} & ReloadAck)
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
export function encodeMessage(message: AgentMessage | GitCredentialReply | ReloadRequest): string {
  return `${JSON.stringify(message)}\n`;
}

/** Returns the value of a text, or undefined if it is not JSON: an error could quote a credential. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
