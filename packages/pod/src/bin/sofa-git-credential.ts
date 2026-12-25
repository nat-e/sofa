#!/usr/bin/node
import {answerGit} from '../git-credential.ts';
import {SOCKET_PATH} from '../protocol.ts';

process.stdin.setEncoding('utf8');
try {
  process.stdout.write(await answerGit(process.argv[2], process.stdin, SOCKET_PATH));
} catch (error) {
  console.error(`sofa-git-credential: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
