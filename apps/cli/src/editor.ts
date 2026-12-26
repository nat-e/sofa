import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CliError} from './cli-error.ts';
import type {Terminal} from './terminal.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** The lines at the top of the file that show why the last save failed. */
const ERROR_BANNER = /^(?:# ![^\n]*(?:\n|$))+/;

/**
 * Lets the user edit a text in `$VISUAL`, `$EDITOR` or vi, as a file called `fileName`, and passes the
 * result to `save`. When `save` throws a `CliError`, offers to edit the same text again, with the error
 * at its top. Returns what `save` returns, or null if the user changed nothing.
 *
 * @throws {CliError} If the editor fails, or the user gives up after `save` failed.
 */
export async function editText<T>(
  fileName: string,
  original: string,
  save: (text: string) => Promise<T>,
  terminal: Terminal,
): Promise<T | null> {
  return withEditor(fileName, async edit => {
    let content = original;
    for (;;) {
      const text = (await edit(content)).replace(ERROR_BANNER, '');
      if (text === original) {
        return null;
      }

      try {
        return await save(text);
      } catch (error) {
        if (!(error instanceof CliError)) {
          throw error;
        }
        if (!(await terminal.confirm(`${error.message}\nEdit again?`))) {
          throw new CliError('Your changes were not saved', {cause: error});
        }
        content = `${error.message.replaceAll(/^/gm, '# ! ')}\n${text}`;
      }
    }
  });
}

/**
 * Passes `use` a function that opens text in the user's editor and returns the edited text. The text
 * is in a file only this user can read, deleted however `use` ends, even by a signal.
 */
async function withEditor<T>(
  fileName: string,
  use: (edit: (content: string) => Promise<string>) => Promise<T>,
): Promise<T> {
  const [command = 'vi', ...args] = editorCommand();
  const directory = mkdtempSync(join(tmpdir(), 'sofa-'));
  const path = join(directory, fileName);
  let editor: ChildProcess | undefined;

  const cleanUp = () => {
    for (const signal of SIGNALS) {
      process.off(signal, onSignal);
    }
    rmSync(directory, {recursive: true, force: true});
  };
  const onSignal = (signal: NodeJS.Signals) => {
    // Ctrl+C also reaches the editor, which decides what it does
    if (editor && signal === 'SIGINT') {
      return;
    }
    editor?.kill(signal);
    cleanUp();
    // Without a listener, the signal ends the process
    process.kill(process.pid, signal);
  };
  for (const signal of SIGNALS) {
    process.on(signal, onSignal);
  }

  try {
    return await use(async content => {
      await writeFile(path, content, {mode: 0o600});
      editor = spawn(command, [...args, path], {stdio: 'inherit'});
      try {
        await waitForEditor(editor, command);
      } finally {
        editor = undefined;
      }
      return readFile(path, 'utf8');
    });
  } finally {
    cleanUp();
  }
}

/** Waits until the editor exits, and throws a `CliError` unless it succeeded. */
async function waitForEditor(editor: ChildProcess, command: string): Promise<void> {
  let code: unknown;
  try {
    [code] = await once(editor, 'exit');
  } catch (error) {
    throw new CliError(`Cannot start the editor "${command}". Set $VISUAL or $EDITOR to another`, {
      cause: error,
    });
  }
  if (code !== 0) {
    throw new CliError(`The editor "${command}" failed or was aborted. Nothing was saved`);
  }
}

/**
 * Returns the words of the command that starts the user's editor. Reads quotes and backslashes like a
 * shell, but expands nothing.
 *
 * @throws {CliError} If a quote is not closed.
 */
export function editorCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  const command = env.VISUAL?.trim() || env.EDITOR?.trim() || 'vi';
  const tokens = command.matchAll(
    /'(?<single>[^']*)'|"(?<double>(?:[^"\\]|\\.)*)"|\\(?<escaped>.)|(?<space>\s+)|(?<plain>[^\s'"\\]+)|(?<unclosed>.)/gsu,
  );

  const words: string[] = [];
  let word: string | undefined;
  for (const {groups = {}} of tokens) {
    const {single, double, escaped, space, plain, unclosed} = groups;
    if (unclosed !== undefined) {
      throw new CliError(`$VISUAL or $EDITOR has an unclosed ${unclosed}: ${command}`);
    }
    if (space === undefined) {
      const part = single ?? double?.replaceAll(/\\([$`"\\])/g, '$1') ?? escaped ?? plain ?? '';
      word = (word ?? '') + part;
    } else if (word !== undefined) {
      words.push(word);
      word = undefined;
    }
  }
  return word === undefined ? words : [...words, word];
}
