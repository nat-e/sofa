import {createConnection} from 'node:net';
import {addAbortSignal} from 'node:stream';
import {
  type GitCredentialRequest,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
} from '@sofa/contract';
import {z} from 'zod';
import {encodeMessage, type GitCredentialReply} from './protocol.ts';

const REPLY_TIMEOUT_MS = 15_000;

const GitCredentialReplySchema = z.discriminatedUnion('ok', [
  z.object({ok: z.literal(true), credential: GitCredentialResponseSchema}),
  z.object({ok: z.literal(false), code: z.string(), message: z.string()}),
]) satisfies z.ZodType<GitCredentialReply>;

interface ReplyOptions {
  timeoutMs?: number;
}

/**
 * Gets a Git credential from the control plane, through `sofa-agent`.
 *
 * @throws {Error} If there is none. The message is for the user.
 */
export async function requestGitCredential(
  socketPath: string,
  request: GitCredentialRequest,
  {timeoutMs = REPLY_TIMEOUT_MS}: ReplyOptions = {},
): Promise<GitCredentialResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const socket = addAbortSignal(timeout, createConnection(socketPath));
  socket.setEncoding('utf8');
  socket.write(encodeMessage({type: 'git-credential', ...request}));

  let line = '';
  try {
    // Leaving the loop disconnects
    for await (const chunk of socket) {
      line += chunk;
      if (line.endsWith('\n')) {
        break;
      }
    }
  } catch (error) {
    throw new Error(timeout.aborted ? 'sofa-agent did not answer' : 'Could not reach sofa-agent', {
      cause: error,
    });
  }
  if (!line.endsWith('\n')) {
    throw new Error('sofa-agent stopped before it answered');
  }

  const reply = GitCredentialReplySchema.parse(JSON.parse(line));
  if (!reply.ok) {
    throw new Error(reply.message);
  }
  return reply.credential;
}

/**
 * Answers Git, which runs a credential helper with an operation and attributes on its input. Returns
 * the attributes to print: none if it is not about getting a credential for GitHub.
 *
 * @throws {Error} If there is no credential. The message is for the user.
 */
export async function answerGit(
  operation: string | undefined,
  input: AsyncIterable<string>,
  socketPath: string,
): Promise<string> {
  // The others, `store` and `erase`, are about credentials that a helper keeps
  if (operation !== 'get') {
    return '';
  }
  const attributes = await readAttributes(input);
  const host = attributes.get('host') ?? '';
  if (attributes.get('protocol') !== 'https' || host.toLowerCase() !== 'github.com') {
    return '';
  }

  const path = attributes.get('path') || undefined;
  const {username, password, expiresAt} = await requestGitCredential(socketPath, {host, path});
  const expiry = Math.floor(Date.parse(expiresAt) / 1000);
  // A line break would add attributes
  if (/[\r\n\0]/.test(username + password) || !Number.isFinite(expiry)) {
    throw new Error('The control plane answered with an invalid credential');
  }
  return `username=${username}\npassword=${password}\npassword_expiry_utc=${expiry}\n`;
}

/** Reads lines of `name=value`, until an empty one or the end. */
async function readAttributes(input: AsyncIterable<string>): Promise<Map<string, string>> {
  let text = '';
  for await (const chunk of input) {
    text += chunk;
    if (/(?:^|\n)\r?\n/.test(text)) {
      break;
    }
  }

  const attributes = new Map<string, string>();
  for (const line of text.split('\n').map(item => item.replace(/\r$/, ''))) {
    if (line === '') {
      break;
    }
    const separator = line.indexOf('=');
    if (separator !== -1) {
      attributes.set(line.slice(0, separator), line.slice(separator + 1));
    }
  }
  return attributes;
}
