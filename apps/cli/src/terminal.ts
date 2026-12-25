import {createInterface} from 'node:readline';
import {text} from 'node:stream/consumers';

/** The parts of the terminal that commands need, besides their output. */
export interface Terminal {
  /** Whether the user can use an editor and answer questions. */
  readonly isInteractive: boolean;
  /** Reads the standard input until its end. */
  readInput(): Promise<string>;
  /** Asks a question whose default answer is yes. Leaving, such as with Ctrl+C, means no. */
  confirm(question: string): Promise<boolean>;
}

/** The terminal that runs this process. */
export const processTerminal: Terminal = {
  isInteractive: process.stdin.isTTY && process.stdout.isTTY,

  readInput() {
    return text(process.stdin);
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
};
