import {WORKSPACE_TOOLS} from '@sofa/contract';
import {expect, it} from 'vitest';
import server from './workspace-tools-server.ts';

const CLIENT = {client: {name: 'test', version: '1.0.0'}, capabilities: {}};

/** Sends a request to the server as Metorial does, and returns its result. */
async function request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const {messages, error} = await server.handleMcpMessages({
    config: {},
    authConfig: {},
    client: CLIENT,
    message: [{jsonrpc: '2.0', id: 1, method, params}],
  });
  expect(error).toBeNull();
  const [reply] = messages;
  return reply && 'result' in reply ? reply.result : reply;
}

it('lists every tool with its description and input', async () => {
  const tools = Object.values(WORKSPACE_TOOLS);

  expect(await request('tools/list')).toMatchObject({
    tools: tools.map(({name, description, input}) => ({
      name,
      description,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(
          Object.keys(input.shape).map(field => [field, expect.any(Object)]),
        ),
      },
    })),
  });
});

it('says to call the tools through Sofa', async () => {
  expect(
    await request('tools/call', {name: 'workspace_start', arguments: {prompt: 'Fix it'}}),
  ).toMatchObject({isError: true, content: [{text: expect.stringContaining('through Sofa')}]});
});
