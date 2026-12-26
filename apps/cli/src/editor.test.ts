import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {editorCommand} from './editor.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

it.each([
  ['vi', ['vi']],
  ['code --wait', ['code', '--wait']],
  ['  nvim   -u NONE ', ['nvim', '-u', 'NONE']],
  ['"/Applications/My Editor" -w', ['/Applications/My Editor', '-w']],
  ["'/a b'/edit --title 'it is'", ['/a b/edit', '--title', 'it is']],
  ['/a\\ b/edit ""', ['/a b/edit', '']],
  ['edit "a \\"b\\" \\n $HOME"', ['edit', 'a "b" \\n $HOME']],
])('splits the command %s', (command, words) => {
  expect(editorCommand({EDITOR: command})).toEqual(words);
});

it('prefers $VISUAL to $EDITOR, and both to vi', () => {
  expect(editorCommand({VISUAL: 'nvim', EDITOR: 'nano'})).toEqual(['nvim']);
  expect(editorCommand({VISUAL: ' ', EDITOR: 'nano'})).toEqual(['nano']);
  expect(editorCommand({})).toEqual(['vi']);
});

it.each(['"code --wait', "code '", 'code \\'])('rejects the unfinished command %s', command => {
  expect(() => editorCommand({EDITOR: command})).toThrow(/unclosed/);
});

describe('signals', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
    await mkdir(join(directory, 'tmp'));
  });

  afterEach(async () => {
    expect(await readdir(join(directory, 'tmp'))).toEqual([]);
    await rm(directory, {recursive: true});
  });

  /**
   * Starts a process that edits YAML with a shell script, which can write to `$LOG`. Saving logs
   * "saving", then takes `saveMs`.
   */
  async function startEditing(script: string, saveMs: number): Promise<ChildProcess> {
    const editorPath = join(directory, 'editor.sh');
    await writeFile(editorPath, script);
    const program = `
      import {appendFileSync} from 'node:fs';
      import {setTimeout} from 'node:timers/promises';
      import {editText} from './src/editor.ts';
      await editText('project.yaml', 'name: life', async () => {
        appendFileSync(process.env.LOG, 'saving\\n');
        await setTimeout(${saveMs});
      }, {});`;
    return spawn(process.execPath, ['--input-type=module', '--eval', program], {
      env: {
        ...process.env,
        LOG: join(directory, 'log'),
        TMPDIR: join(directory, 'tmp'),
        VISUAL: `sh '${editorPath}'`,
      },
      stdio: 'ignore',
    });
  }

  function readLog(): Promise<string> {
    return readFile(join(directory, 'log'), 'utf8').catch(() => '');
  }

  it.each(SIGNALS)('deletes the file when %s arrives while saving', async signal => {
    const child = await startEditing('echo "name: work" > "$1"', /* saveMs= */ 60_000);
    await expect.poll(readLog).toBe('saving\n');

    child.kill(signal);

    expect(await once(child, 'exit')).toEqual([null, signal]);
  });

  it.each(['SIGTERM', 'SIGHUP'] as const)(
    'passes %s on to the open editor, and deletes the file',
    async signal => {
      const child = await startEditing(
        `trap 'echo stopped >> "$LOG"; exit 1' ${signal.replace('SIG', '')}
        echo open >> "$LOG"
        while :; do sleep 0.05; done`,
        /* saveMs= */ 0,
      );
      await expect.poll(readLog).toBe('open\n');

      child.kill(signal);

      expect(await once(child, 'exit')).toEqual([null, signal]);
      await expect.poll(readLog).toBe('open\nstopped\n');
    },
  );

  it('leaves SIGINT to the open editor', async () => {
    const child = await startEditing(
      `echo open >> "$LOG"
      while [ ! -e "$LOG.close" ]; do sleep 0.05; done
      echo "name: work" > "$1"`,
      /* saveMs= */ 0,
    );
    await expect.poll(readLog).toBe('open\n');

    child.kill('SIGINT');
    // Gives the signal time to end the process, if nothing handled it
    await setTimeout(200);
    await writeFile(join(directory, 'log.close'), '');

    expect(await once(child, 'exit')).toEqual([0, null]);
    expect(await readLog()).toBe('open\nsaving\n');
  });
});
