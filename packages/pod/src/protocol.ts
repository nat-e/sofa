import type {
  AgentState,
  GitCredentialRequest,
  GitCredentialResponse,
  JobResult,
} from '@sofa/contract';

/** The Unix socket of `sofa-agent`, which the other processes of the pod connect to. */
export const SOCKET_PATH = '/tmp/sofa-agent.sock';
/** The file with the URL of `sofa-agent`'s MCP server, which it writes before it creates the socket. */
export const MCP_URL_PATH = '/tmp/sofa-mcp.url';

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

/** What Pi said at the end of a run, in one of the tabs. It is sent once, and not part of a tab's state. */
export interface TabOutput {
  /** The start of the answer, which the control plane accepts as `lastOutput`. */
  text: string;
  /** Whether it comes from the workspace's first tab. */
  primary?: boolean;
}

/** The end of a workspace's setup. */
export interface Readiness {
  /** The host key of the workspace's SSH server, if it has one. */
  sshHostPublicKey?: string;
}

/** The request of `sofa-agent` that a Pi tab gives a message to Pi. */
export interface DeliveryRequest {
  type: 'deliver-message';
  id: string;
  text: string;
}

/** The answer of a Pi tab to a `DeliveryRequest`. */
export interface MessageAck {
  /** The ID of the message. */
  id: string;
  /** Whether Pi has the message. If not, `sofa-agent` tries again later. */
  ok: boolean;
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

/** A request of `sofa-agent` to a Pi tab, which answers with a `MessageAck` or a `ReloadAck`. */
export type TabDirective = DeliveryRequest | ReloadRequest;

/**
 * A message to `sofa-agent`: the state of a Pi tab, its answer to a `TabDirective`, what its Pi said at
 * the end of a run, that the workspace is set up, a request for a Git credential, a request to wait for the provider tokens, or the end of a
 * scheduled job. Only the last three have an answer: a `GitCredentialReply`, a `SyncTokensReply` once
 * `auth.json` has the tokens, and a `JobResultReply` once the control plane has the result.
 */
export type AgentMessage =
  | ({type: 'state'} & TabState)
  | ({type: 'message-ack'} & MessageAck)
  | ({type: 'reload-ack'} & ReloadAck)
  | ({type: 'output'} & TabOutput)
  | ({type: 'ready'} & Readiness)
  | ({type: 'git-credential'} & GitCredentialRequest)
  | {type: 'sync-tokens'}
  | {type: 'job-result'; result: JobResult};

/** A failed request, with the control plane's error or one of `sofa-agent`'s own. */
export interface AgentError {
  ok: false;
  code: string;
  message: string;
}

/** The answer of `sofa-agent` to a request for a Git credential. */
export type GitCredentialReply = {ok: true; credential: GitCredentialResponse} | AgentError;

/** The answer of `sofa-agent` to a request to wait for the provider tokens. */
export type SyncTokensReply = {ok: true} | AgentError;

/** The answer of `sofa-agent` to the result of a job. */
export type JobResultReply = {ok: true} | AgentError;

/** Returns the line that carries a message or its answer. */
export function encodeMessage(
  message: AgentMessage | GitCredentialReply | SyncTokensReply | JobResultReply | TabDirective,
): string {
  // Node's readline also ends a line at these two, which JSON leaves as they are
  const json = JSON.stringify(message)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `${json}\n`;
}

/** Returns the value of a text, or undefined if it is not JSON: an error could quote a credential. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
