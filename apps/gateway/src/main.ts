/**
 * @fileoverview Decides what an SSH connection to the gateway can do. Reads the command the client
 * asked for from `SSH_ORIGINAL_COMMAND`, writes the host key of its workspace to the `known_hosts`
 * file in the first argument, and prints `ssh` or `mosh`, the pod's address and its port, with tabs
 * between them. Fails with a message for the user if it cannot connect.
 */

import {writeFileSync} from 'node:fs';
import {fetchConnection} from './connect.ts';
import {parseSshCommand} from './ssh-command.ts';

try {
  const {SSH_ORIGINAL_COMMAND = '', SOFA_API_PRIVATE_URL} = process.env;
  const [, , knownHostsPath] = process.argv;
  if (!SOFA_API_PRIVATE_URL || !knownHostsPath) {
    throw new Error('The gateway is not configured');
  }

  const {mode, workspace} = parseSshCommand(SSH_ORIGINAL_COMMAND);
  const {podIp, sshPort, sshHostPublicKey} = await fetchConnection(SOFA_API_PRIVATE_URL, workspace);

  writeFileSync(knownHostsPath, `[${podIp}]:${sshPort} ${sshHostPublicKey}\n`, {mode: 0o600});
  process.stdout.write(`${mode}\t${podIp}\t${sshPort}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
