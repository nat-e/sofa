import type {AgentState, GitCredentialRequest, GitCredentialResponse} from '@sofa/contract';

/** The Unix socket of `sofa-agent`, which the other processes of the pod connect to. */
export const SOCKET_PATH = '/tmp/sofa-agent.sock';
/** The file with the URL of `sofa-agent`'s MCP server, which it writes before it creates the socket. */
export const MCP_URL_PATH = '/tmp/sofa-mcp.url';
/** The JSON file with the sections that `pi-bridge` adds to Pi's system prompt. */
export const PROMPT_SECTIONS_PATH = '/tmp/sofa-prompt-sections.json';

/** The variable that is `1` in the workspace's first tab. */
export const PRIMARY_TAB_VARIABLE = 'SOFA_PRIMARY_TAB';

/** The state of a Pi tab. It lasts until the tab sends another one or disconnects. */
export interface TabState {
  state: AgentState;
  /** The question a `waiting` Pi asks. */
  waitingFor?: string;
  /** Whether it is the workspace's first tab, which gets the messages. */
  primary?: boolean;
}

/** The last answer of Pi in a run, in one of the tabs. It is sent once, and not part of a tab's state. */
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

/**
 * A message to `sofa-agent`: the state of a Pi tab, its answer to a `DeliveryRequest`, what its Pi said at
 * the end of a run, that the workspace is set up, a request for a Git credential, or one to wait for the
 * provider tokens. Only the last two have an answer: a `GitCredentialReply`, and a `SyncTokensReply` once
 * `auth.json` has the tokens.
 */
export type AgentMessage =
  | ({type: 'state'} & TabState)
  | ({type: 'message-ack'} & MessageAck)
  | ({type: 'output'} & TabOutput)
  | ({type: 'ready'} & Readiness)
  | ({type: 'git-credential'} & GitCredentialRequest)
  | {type: 'sync-tokens'};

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

/** Returns the line that carries a message or its answer. */
export function encodeMessage(
  message: AgentMessage | GitCredentialReply | SyncTokensReply | DeliveryRequest,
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
