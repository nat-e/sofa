import {once} from 'node:events';
import {rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import type {GitCredentialResponse} from '@sofa/contract';
import {encodeMessage} from '../src/protocol.ts';

/** A `sofa-agent` that answers every line it gets with the same text. */
export class FakeAgent {
  /** The messages so far. */
  readonly messages: unknown[] = [];
  /** The answer, or null to disconnect instead. */
  answer: string | null = '';
  private readonly server = createServer(socket => {
    createInterface({input: socket}).on('line', line => {
      this.messages.push(JSON.parse(line));
      if (this.answer === null) {
        socket.destroy();
      } else {
        socket.write(this.answer);
      }
    });
  });

  async listen(socketPath: string): Promise<void> {
    rmSync(socketPath, {force: true});
    this.server.listen(socketPath);
    await once(this.server, 'listening');
  }

  /** Answers with a credential that has these fields. */
  give(fields: Partial<GitCredentialResponse> = {}): void {
    const credential: GitCredentialResponse = {
      username: 'x-access-token',
      password: 'ghs_secret',
      expiresAt: '2026-12-25T11:00:00.900Z',
      ...fields,
    };
    this.answer = encodeMessage({ok: true, credential});
  }

  /** Answers with an error. */
  refuse(message: string): void {
    this.answer = encodeMessage({ok: false, code: 'FORBIDDEN', message});
  }

  close(): void {
    this.server.close();
  }
}
