import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Puts a command in a folder of the path that logs its arguments, then runs a shell script. Returns
 * the function that reads the arguments of each call so far.
 */
export function fakeCommand(directory: string, name: string, script = ''): () => string[][] {
  const path = join(directory, name);
  const log = `${path}.log`;
  // One call in each line, as the arguments have no line breaks
  writeFileSync(path, `#!/bin/sh\n(printf '%s\\0' "$@"; echo) >> '${log}'\n${script}\n`);
  chmodSync(path, 0o755);
  return () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trimEnd()
          .split('\n')
          .map(line => line.split('\0').slice(0, -1))
      : [];
}
