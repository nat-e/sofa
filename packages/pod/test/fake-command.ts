import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Puts a command in a folder of the path that logs its arguments, then runs a shell script. Returns
 * the function that reads the arguments of each call so far.
 */
export function fakeCommand(directory: string, name: string, script = ''): () => string[][] {
  const path = join(directory, name);
  const log = `${path}.log`;
  // The number of arguments comes first, as they can have line breaks
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\0' "$#" "$@" >> '${log}'\n${script}\n`);
  chmodSync(path, 0o755);
  return () => (existsSync(log) ? parseCalls(readFileSync(log, 'utf8')) : []);
}

function parseCalls(log: string): string[][] {
  const words = log.split('\0').slice(0, -1);
  const calls: string[][] = [];
  while (words.length > 0) {
    calls.push(words.splice(0, Number(words.shift())));
  }
  return calls;
}
