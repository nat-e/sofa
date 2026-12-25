#!/usr/bin/node
import {runGh} from '../gh.ts';
import {SOCKET_PATH} from '../protocol.ts';

try {
  process.exitCode = await runGh({
    args: process.argv.slice(2),
    env: process.env,
    cwd: process.cwd(),
    socketPath: SOCKET_PATH,
    ghPath: '/usr/bin/gh',
  });
} catch (error) {
  if (!(error instanceof Error)) {
    throw error;
  }
  console.error(`sofa-gh: ${error.message}`);
  process.exitCode = 1;
}
