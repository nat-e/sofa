import {CliError} from './cli-error.ts';
import {readTextFile, type Terminal} from './terminal.ts';

/** The place that a text comes from: an option or a file. */
export type TextSource = {text: string} | {file: string};

/**
 * Returns where the options say that a text is, or null if they do not. `option` is the name of the one
 * that has the text itself.
 *
 * @throws {CliError} If they name two places.
 */
export function readTextOptions(
  option: 'body' | 'prompt',
  text?: string,
  file?: string,
): TextSource | null {
  if (text !== undefined && file !== undefined) {
    throw new CliError(`Choose --${option} or --file. See sofa --help`);
  }
  if (text !== undefined) {
    return {text};
  }
  return file === undefined ? null : {file};
}

/** Returns the text that an option has or refers to. */
export async function readText(source: TextSource, terminal: Terminal): Promise<string> {
  return 'text' in source ? source.text : readTextFile(source.file, terminal);
}

/** Throws a `CliError` that names the `alternative` to an editor, unless the user can use one. */
export function requireInteractive(terminal: Terminal, alternative: string): void {
  if (!terminal.isInteractive) {
    throw new CliError(`Editing needs a terminal. ${alternative}`);
  }
}
