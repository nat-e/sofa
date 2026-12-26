import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {text} from 'node:stream/consumers';

/** An OpenAI-compatible model that reads these skills, one in each answer, and then says `Deployed`. */
export class FakeModel {
  /** The bodies of the requests so far. */
  readonly requests: string[] = [];
  private readonly reads: object[];
  private readonly server = createServer(async (request, response) => {
    const read = this.reads[this.requests.length];
    this.requests.push(await text(request));
    const call = {name: 'read_metorial_skill', arguments: JSON.stringify(read)};
    const delta = read
      ? {
          tool_calls: [
            {index: 0, id: `call_${this.requests.length}`, type: 'function', function: call},
          ],
        }
      : {content: 'Deployed'};
    const chunk = (fields: object, finishReason: string | null) => {
      const choices = [{index: 0, delta: fields, finish_reason: finishReason}];
      const body = {id: '1', object: 'chat.completion.chunk', created: 1, model: 'fake', choices};
      return `data: ${JSON.stringify(body)}\n\n`;
    };
    response.writeHead(200, {'content-type': 'text/event-stream'});
    response.write(chunk({role: 'assistant', ...delta}, null));
    response.end(`${chunk({}, read ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
  });

  constructor(reads: object[]) {
    this.reads = reads;
  }

  /** Listens on a port of its own, and returns the URL for Pi. */
  async listen(): Promise<string> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a server on a port has an AddressInfo
    const {port} = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/v1`;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}
