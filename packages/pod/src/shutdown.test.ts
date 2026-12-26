import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {stopTmux} from './shutdown.ts';

let directory: string;
let children: ChildProcess[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sofa-shutdown-'));
  children = [];
  vi.stubEnv('PATH', `${directory}${delimiter}${process.env.PATH}`);
});

afterEach(() => {
  for (const child of children) {
    child.kill('SIGKILL');
  }
  vi.unstubAllEnvs();
  rmSync(directory, {recursive: true});
});

/** Puts a tmux in the path that has these panes, and logs its commands. */
function fakeTmux(panes: string[]): void {
  const path = join(directory, 'tmux');
  writeFileSync(join(directory, 'panes'), panes.map(pane => `${pane}\n`).join(''));
  writeFileSync(
    path,
    `#!/bin/sh
echo "$1" >> '${directory}/calls'
[ "$1" != list-panes ] || cat '${directory}/panes'
`,
  );
  chmodSync(path, 0o755);
}

function tmuxCalls(): string[] {
  return readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n');
}

/** Starts a shell script that leads a group, like a program in a pane, and waits for its output. */
async function startProgram(script: string): Promise<ChildProcess & {pid: number}> {
  const child = spawn('sh', ['-c', script], {
    detached: true,
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await once(child.stdout, 'data');
  const {pid} = child;
  if (pid === undefined) {
    throw new Error('The program did not start');
  }
  return Object.assign(child, {pid});
}

function hasEnded({exitCode, signalCode}: ChildProcess): boolean {
  return exitCode !== null || signalCode !== null;
}

it('lets the programs end by themselves before it stops tmux', async () => {
  const program = await startProgram(
    `trap 'sleep 0.3; echo saved > saved; exit' TERM; echo ready; while :; do sleep 0.05; done`,
  );
  fakeTmux([`0 ${program.pid}`]);

  await stopTmux();

  expect(existsSync(join(directory, 'saved'))).toBe(true);
  expect(tmuxCalls()).toEqual(['list-panes', 'kill-server']);
});

it('also ends what the programs started', async () => {
  const program = await startProgram(
    `(trap 'echo stopped > stopped; exit' TERM; echo ready; while :; do sleep 0.05; done) & wait`,
  );
  fakeTmux([`0 ${program.pid}`]);

  await stopTmux();

  await expect.poll(() => existsSync(join(directory, 'stopped'))).toBe(true);
});

it('leaves the process alone that now has the ID of one that ended', async () => {
  const recycled = await startProgram('echo ready; exec sleep 60');
  fakeTmux([`1 ${recycled.pid}`, '0 0', '0 1', `0 ${process.pid}`, '0', '']);

  await stopTmux();

  expect(hasEnded(recycled)).toBe(false);
});

it('does not wait for longer than the limit', async () => {
  const stubborn = await startProgram(`trap '' TERM; echo ready; while :; do sleep 0.05; done`);
  fakeTmux([`0 ${stubborn.pid}`]);
  const startedAt = performance.now();

  await stopTmux({timeoutMs: 200});

  expect(performance.now() - startedAt).toBeLessThan(2_000);
  expect(tmuxCalls()).toEqual(['list-panes', 'kill-server']);
});

it('does nothing when tmux does not run', async () => {
  writeFileSync(join(directory, 'tmux'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(directory, 'tmux'), 0o755);

  await expect(stopTmux()).resolves.toBeUndefined();
});
