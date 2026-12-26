import {once} from 'node:events';
import {chmodSync, rmSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {AgentMessageSchema, answerCredentialRequest, type ControlPlaneClient} from './agent.ts';
import {encodeMessage, parseJson} from './protocol.ts';

/** A server of Git credentials that runs. */
export interface CredentialServer {
  /** Disconnects every process, and removes the socket. */
  close(): void;
}

/**
 * Gives Git credentials to the pod's other processes, like `sofa-agent` does in a workspace, which
 * reports to the control plane too. Only this user can connect to the socket.
 */
export async function serveGitCredentials(
  socketPath: string,
  controlPlane: Pick<ControlPlaneClient, 'getGitCredential'>,
): Promise<CredentialServer> {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', error => {
      console.error('A connection failed', error);
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
    const lines = createInterface({input: socket});
    lines.on('line', line => {
      const message = AgentMessageSchema.safeParse(parseJson(line)).data;
      if (message?.type === 'git-credential') {
        const {host, path} = message;
        void answerCredentialRequest(socket, controlPlane, {host, path});
      } else {
        socket.write(
          encodeMessage({
            ok: false,
            code: 'INVALID_MESSAGE',
            message: 'A prepare only has Git credentials',
          }),
        );
      }
    });
    // It repeats the errors of the socket, which would end the process if nothing handled them
    lines.on('error', () => undefined);
  });

  rmSync(socketPath, {force: true});
  server.listen(socketPath);
  await once(server, 'listening');
  chmodSync(socketPath, 0o600);

  return {
    close() {
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  };
}
