import {isIP} from 'node:net';
import {WorkspaceNameSchema} from '@sofa/contract';
import {z} from 'zod';

const MAX_COMMAND_BYTES = 1024;

/** The words of a command: plain ones, and those in single quotes, as mosh writes them. */
const COMMAND_PATTERN = /^(?:'[^']*'|[\w.:=@/+-]+)(?: +(?:'[^']*'|[\w.:=@/+-]+))*$/;
const WORD_PATTERN = /'(?<quoted>[^']*)'|(?<plain>[^ ']+)/g;

/** The locale variables that mosh passes on. */
const LOCALE_PATTERN =
  /^(?:LANG|LANGUAGE|LC_(?:CTYPE|NUMERIC|TIME|COLLATE|MONETARY|MESSAGES|PAPER|NAME|ADDRESS|TELEPHONE|MEASUREMENT|IDENTIFICATION|ALL))=[\w.:@-]*$/;

/** The options of `mosh-server new` that take a value, and whether a value is valid. */
const MOSH_OPTIONS = new Map<string, (value: string) => boolean>([
  ['-c', value => /^\d{1,10}$/.test(value)],
  ['-i', value => isIP(value) !== 0],
  ['-l', value => LOCALE_PATTERN.test(value)],
  ['-p', value => /^\d{1,5}(?::\d{1,5})?$/.test(value)],
]);

const WorkspaceSchema = z.union([WorkspaceNameSchema, z.uuid()]);

/** A request to attach to a workspace. */
export interface AttachRequest {
  /** The program that carries the terminal: SSH itself, or a mosh server that it starts. */
  mode: 'ssh' | 'mosh';
  /** The workspace's name or ID. */
  workspace: string;
}

/**
 * Reads the command an SSH client asks for. Only `attach <workspace>` is allowed, alone or as the
 * command of the `mosh-server new` that mosh starts. The options of mosh are checked, but not used.
 *
 * @throws {Error} If it is any other command.
 */
export function parseSshCommand(command: string): AttachRequest {
  if (command === '') {
    throw new Error('Sofa has no shell. Use sofa attach <workspace>');
  }
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES || !COMMAND_PATTERN.test(command)) {
    throw refusal();
  }
  const words = Array.from(
    command.matchAll(WORD_PATTERN),
    ({groups}) => groups?.quoted ?? groups?.plain ?? '',
  );

  const isMosh = words[0] === 'mosh-server';
  const [attach, workspace, ...rest] = isMosh ? moshCommand(words) : words;
  if (attach !== 'attach' || rest.length > 0) {
    throw refusal();
  }
  const name = WorkspaceSchema.safeParse(workspace);
  if (!name.success) {
    throw new Error('Invalid workspace name');
  }
  return {mode: isMosh ? 'mosh' : 'ssh', workspace: name.data};
}

/** Returns the words after the options of `mosh-server new`, which must be valid. */
function moshCommand([, action, ...words]: string[]): string[] {
  if (action !== 'new') {
    throw refusal();
  }
  while (words.length > 0) {
    const option = words.shift() ?? '';
    if (option === '--') {
      return words;
    }
    // Binds to the address SSH uses, and has no value
    if (option !== '-s' && !MOSH_OPTIONS.get(option)?.(words.shift() ?? '')) {
      throw refusal();
    }
  }
  throw refusal();
}

function refusal(): Error {
  return new Error('Only sofa attach can use this server');
}
