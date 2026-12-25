/**
 * @fileoverview Decides what an SSH connection to the gateway can do. Reads the command the client
 * asked for from `SSH_ORIGINAL_COMMAND`, and writes the host key of its workspace to a new
 * `known_hosts` file, in `/tmp` or the folder in the first argument. Prints `ssh` or `mosh`, the pod's
 * address, its port and the file's path, with tabs between them. If it cannot connect, fails with a
 * message for the user, and leaves no file.
 */

import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fetchConnection} from './connect.ts';
import {parseSshCommand} from './ssh-command.ts';

try {
  const {SSH_ORIGINAL_COMMAND = '', SOFA_API_PRIVATE_URL} = process.env;
  const [, , directory = '/tmp'] = process.argv;
  if (!SOFA_API_PRIVATE_URL) {
    throw new Error('The gateway is not configured');
  }

  const {mode, workspace} = parseSshCommand(SSH_ORIGINAL_COMMAND);
  const {podIp, sshPort, sshHostPublicKey} = await fetchConnection(SOFA_API_PRIVATE_URL, workspace);

  const knownHostsPath = join(directory, `sofa-kh.${randomUUID()}`);
  writeFileSync(knownHostsPath, `[${podIp}]:${sshPort} ${sshHostPublicKey}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  process.stdout.write(`${mode}\t${podIp}\t${sshPort}\t${knownHostsPath}\n`);
} catch (error) {
  if (!(error instanceof Error)) {
    throw error;
  }
  console.error(error.message);
  process.exitCode = 1;
}
