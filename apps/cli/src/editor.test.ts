import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, onTestFinished} from 'vitest';
import {editorCommand} from './editor.ts';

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

it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
  'deletes the temporary file when %s ends the process',
  async signal => {
    const directory = await mkdtemp(join(tmpdir(), 'sofa-test-'));
    onTestFinished(() => rm(directory, {recursive: true}));
    const program = `
      import {editYaml} from './src/editor.ts';
      await editYaml('name: life', () => Promise.reject(new Error('Not saved')), {});`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      env: {...process.env, TMPDIR: directory, VISUAL: "sh -c 'sleep 2'"},
      stdio: 'ignore',
    });
    await expect.poll(() => readdir(directory, {recursive: true})).toHaveLength(2);

    child.kill(signal);

    expect(await once(child, 'exit')).toEqual([null, signal]);
    expect(await readdir(directory)).toEqual([]);
  },
);
