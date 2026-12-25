#!/usr/bin/node
import {answerGit} from '../git-credential.ts';
import {SOCKET_PATH} from '../protocol.ts';

process.stdin.setEncoding('utf8');
try {
  process.stdout.write(await answerGit(process.argv[2], process.stdin, SOCKET_PATH));
} catch (error) {
  if (!(error instanceof Error)) {
    throw error;
  }
  console.error(`sofa-git-credential: ${error.message}`);
  process.exitCode = 1;
}
