import {closeSync, openSync, readSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {text} from 'node:stream/consumers';
import {CliError} from './cli-error.ts';

const ENTER_KEYS = ['\r', '\n'];
/** The keys that leave: q, Ctrl+C and Ctrl+D. */
const LEAVE_KEYS = ['q', 'Q', '\u0003', '\u0004'];

/** The parts of the terminal that commands need, besides their output. */
export interface Terminal {
  /** Whether the user can use a program that needs the whole terminal, such as an editor. */
  readonly isInteractive: boolean;
  /** Whether the user can see messages and answer them, even if the output goes elsewhere. */
  readonly canPrompt: boolean;
  /** Reads the standard input until its end. */
  readInput(): Promise<string>;
  /**
   * Reads a secret: a line that the user types without seeing it, or the whole standard input if that is
   * not a terminal. Returns null if the user leaves, such as with Ctrl+C.
   */
  readSecret(message: string): Promise<string | null>;
  /** Asks a question whose default answer is yes. Leaving, such as with Ctrl+C, means no. */
  confirm(question: string): Promise<boolean>;
  /**
   * Asks for a line of text, and returns it, or null if the user leaves, such as with Ctrl+C, or
   * `signal` aborts.
   */
  promptLine(message: string, signal: AbortSignal): Promise<string | null>;
  /** Shows a message while the command runs. */
  notify(message: string): void;
  /**
   * Shows a message, and waits for the user to choose between an action, such as "reconnect", and
   * closing. Returns whether they chose the action, with Enter. Without one, all keys only close.
   */
  promptContinue(message: string, retryAction?: string): Promise<boolean>;
}

/** The terminal that runs this process. */
export const processTerminal: Terminal = {
  isInteractive: process.stdin.isTTY && process.stdout.isTTY,
  canPrompt: Boolean(process.stdin.isTTY && process.stderr.isTTY),

  readInput() {
    return text(process.stdin);
  },

  readSecret(message) {
    if (!process.stdin.isTTY) {
      return processTerminal.readInput();
    }
    // The prompt turns off the echo of the terminal, and this drops its own
    const output = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const prompt = createInterface({input: process.stdin, output, terminal: true});
    process.stderr.write(message);
    return new Promise(resolve => {
      prompt.once('close', () => {
        process.stderr.write('\n');
        resolve(null);
      });
      prompt.once('line', line => {
        resolve(line);
        prompt.close();
      });
    });
  },

  confirm(question) {
    // Not on stdout, which only has a command's result
    const prompt = createInterface({input: process.stdin, output: process.stderr});
    return new Promise(resolve => {
      prompt.once('close', () => {
        resolve(false);
      });
      prompt.question(`${question} [Y/n] `, answer => {
        resolve(!/^\s*n/i.test(answer));
        prompt.close();
      });
    });
  },

  promptLine(message, signal) {
    if (signal.aborted) {
      return Promise.resolve(null);
    }
    const prompt = createInterface({input: process.stdin, output: process.stderr});
    const leave = () => {
      // What follows starts on another line than the message
      process.stderr.write('\n');
      prompt.close();
    };
    signal.addEventListener('abort', leave);
    return new Promise(resolve => {
      prompt.once('close', () => {
        signal.removeEventListener('abort', leave);
        resolve(null);
      });
      prompt.question(message, line => {
        resolve(line);
        prompt.close();
      });
    });
  },

  notify(message) {
    process.stderr.write(`${message}\n`);
  },

  promptContinue(message, retryAction) {
    const hint =
      retryAction === undefined
        ? 'Press Enter to close.'
        : `Press Enter to ${retryAction}, or q to close.`;
    processTerminal.notify(`${message}. ${hint}`);
    const isEnter = readEnterKey();
    return Promise.resolve(isEnter && retryAction !== undefined);
  },
};

/**
 * Returns the text of a file, or of the standard input for `-`.
 *
 * @throws {CliError} If it cannot be read.
 */
export async function readTextFile(path: string, terminal: Terminal): Promise<string> {
  try {
    return path === '-' ? await terminal.readInput() : await readFile(path, 'utf8');
  } catch (error) {
    throw new CliError(`Cannot read ${path}`, {cause: error});
  }
}

/**
 * Waits for a key that enters or leaves, and returns whether it enters. Blocks this process: Bun hangs
 * when `process.stdin` is read again after another program had the terminal.
 */
function readEnterKey(): boolean {
  if (!process.stdin.isTTY) {
    return false;
  }
  let terminal: number;
  try {
    terminal = openSync('/dev/tty', 'r');
  } catch {
    return false;
  }
  // Raw, so that a key counts at once, and so does Ctrl+C
  process.stdin.setRawMode(true);
  try {
    const key = Buffer.alloc(1);
    while (readSync(terminal, key) > 0) {
      const isEnter = ENTER_KEYS.includes(key.toString());
      if (isEnter || LEAVE_KEYS.includes(key.toString())) {
        return isEnter;
      }
    }
    return false;
  } finally {
    process.stdin.setRawMode(false);
    closeSync(terminal);
  }
}
