import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Puts a program in a folder of the path that logs its arguments, then runs a shell script. Returns
 * the function that reads the arguments of each call so far, joined with spaces.
 */
export function fakeProgram(directory: string, name: string, script = ''): () => string[] {
  const path = join(directory, name);
  const log = `${path}.log`;
  writeFileSync(path, `#!/bin/sh\necho "$*" >> '${log}'\n${script}\n`);
  chmodSync(path, 0o755);
  return () => (existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : []);
}
